import pg from 'pg';
import { redactUrl, type StoreConfig } from '../config.js';
import { StoreUnavailableError } from '../errors.js';

/** The minimum Postgres major version this code is tested against (requirement R-DB-1, P3). */
export const REQUIRED_PG_MAJOR = 17;

// BIGINT (OID 20) comes back as a string by default; epoch-ms values fit in a JS number.
pg.types.setTypeParser(20, (v) => Number(v));

export interface Queryable {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params?: unknown[]
  ): Promise<pg.QueryResult<R>>;
}

export interface Pools {
  /** Ordinary queries. May sit behind a transaction-mode pooler. */
  main: pg.Pool;
  /** Session-level work. Same as `main` unless DATABASE_DIRECT_URL is set. */
  direct: pg.Pool;
  close(): Promise<void>;
}

/**
 * node-postgres lets values parsed from the connection string override explicit options, so a
 * separately supplied password (DATABASE_PASSWORD / _FILE) would be replaced by "no password" if
 * the URL has none. Put it into the URL instead (unless the URL already carries one).
 */
export function withPassword(url: string, password: string | undefined): string {
  if (!password) return url;
  try {
    const u = new URL(url);
    if (u.password) return url;
    u.password = password;
    return u.toString();
  } catch {
    return url;
  }
}

function makePool(url: string, cfg: StoreConfig, max: number): pg.Pool {
  const pool = new pg.Pool({
    connectionString: withPassword(url, cfg.password),
    max,
    connectionTimeoutMillis: 10_000,
  });
  // An idle client erroring (e.g. server restart) must not crash the process.
  pool.on('error', (err) => console.error('Postgres pool error:', err.message));
  // A checked-out client can error between queries too (the pool stops listening while it is lent
  // out); without a listener that is an uncaught exception that kills the process.
  pool.on('connect', (client) => client.on('error', (err) => console.error('Postgres client error:', err.message)));
  return pool;
}

export function createPools(cfg: StoreConfig): Pools {
  const main = makePool(cfg.databaseUrl, cfg, cfg.poolMax);
  const direct = cfg.directUrl === cfg.databaseUrl ? main : makePool(cfg.directUrl, cfg, 3);
  return {
    main,
    direct,
    async close() {
      await main.end().catch(() => {});
      if (direct !== main) await direct.end().catch(() => {});
    },
  };
}

/** Waits for Postgres to accept connections, with backoff, then fails with a redacted message. */
export async function waitForDatabase(pool: pg.Pool, cfg: StoreConfig): Promise<void> {
  const deadline = Date.now() + cfg.connectTimeoutMs;
  let delay = 250;
  let lastErr: unknown;
  let lastLogged = 0;
  for (;;) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      lastErr = err;
      // Say why we are still waiting (first failure, then every 5s), so a deploy that never gets
      // ready explains itself in the logs instead of only saying "connecting".
      if (Date.now() - lastLogged >= 5000) {
        lastLogged = Date.now();
        console.warn(`Postgres not reachable yet at ${redactUrl(cfg.databaseUrl)}: ${(err as Error)?.message ?? err}`);
      }
      if (Date.now() + delay > deadline) break;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 2000);
    }
  }
  throw new StoreUnavailableError(
    `Cannot reach Postgres at ${redactUrl(cfg.databaseUrl)}: ${(lastErr as Error)?.message ?? lastErr}`
  );
}

/** Logs the server version; refuses a major below the tested one, warns above it. */
export async function checkServerVersion(pool: pg.Pool): Promise<string> {
  const { rows } = await pool.query<{ v: string }>("SELECT current_setting('server_version_num') AS v");
  const num = Number(rows[0].v);
  const major = Math.floor(num / 10000);
  if (major < REQUIRED_PG_MAJOR) {
    throw new StoreUnavailableError(
      `Postgres ${major} is not supported; this build requires major version ${REQUIRED_PG_MAJOR} or newer.`
    );
  }
  if (major > REQUIRED_PG_MAJOR) {
    console.warn(
      `Postgres ${major} is newer than the tested major ${REQUIRED_PG_MAJOR}; continuing.`
    );
  }
  return String(num);
}
