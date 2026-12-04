import fs from 'node:fs';

export interface StoreConfig {
  /** Pooled/primary connection string for ordinary queries. */
  databaseUrl: string;
  /** Direct (non-pooled) connection for session-level work: migrations, advisory lock, NOTIFY. */
  directUrl: string;
  password?: string;
  poolMax: number;
  connectTimeoutMs: number;
}

/** Reads `NAME`, or the contents of the file named by `NAME_FILE` (the file wins). */
export function readSecret(env: NodeJS.ProcessEnv, name: string, opts?: { raw?: boolean }): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) {
    const buf = fs.readFileSync(file);
    return opts?.raw ? buf.toString('latin1') : buf.toString('utf8').replace(/[\r\n]+$/, '');
  }
  const v = env[name];
  return v === undefined || v === '' ? undefined : v;
}

export function loadStoreConfig(env: NodeJS.ProcessEnv = process.env): StoreConfig {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error(
      'DATABASE_URL is not set. Point it at Postgres, e.g. postgres://trip@db:5432/trip ' +
        '(see docs/db-design.md, section 4).'
    );
  }
  const poolMax = Number(env.DATABASE_POOL_MAX);
  return {
    databaseUrl,
    directUrl: env.DATABASE_DIRECT_URL?.trim() || databaseUrl,
    password: readSecret(env, 'DATABASE_PASSWORD'),
    poolMax: Number.isInteger(poolMax) && poolMax > 0 ? poolMax : 10,
    connectTimeoutMs: Number(env.DATABASE_CONNECT_TIMEOUT_MS) > 0 ? Number(env.DATABASE_CONNECT_TIMEOUT_MS) : 60_000,
  };
}

/** Connection string with the password removed, for log and error messages. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return `${u.protocol}//${u.username ? `${u.username}@` : ''}${u.host}${u.pathname}`;
  } catch {
    return '<unparseable DATABASE_URL>';
  }
}
