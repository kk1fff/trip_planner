import type pg from 'pg';
import { MIGRATIONS } from '../migrations/index.js';

/** Advisory lock key shared by migrations and the one-time import (two instances never overlap). */
export const STARTUP_LOCK_KEY = 7_241_001;

/** Runs `fn` while holding the startup advisory lock on one dedicated, direct connection. */
export async function withStartupLock<T>(
  directPool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>
): Promise<T> {
  const client = await directPool.connect();
  let unlockFailed = false;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [STARTUP_LOCK_KEY]);
    try {
      return await fn(client);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [STARTUP_LOCK_KEY]).catch(() => {
        unlockFailed = true;
      });
    }
  } finally {
    // A connection that may still hold the session lock must not go back into the pool.
    client.release(unlockFailed ? new Error('advisory unlock failed') : undefined);
  }
}

/** Applies pending migrations (each in its own transaction). Caller holds the startup lock. */
export async function runMigrations(client: pg.PoolClient): Promise<{ applied: string[]; schemaVersion: number }> {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);
  const done = new Set(
    (await client.query<{ id: string }>('SELECT id FROM schema_migrations')).rows.map((r) => r.id)
  );
  const applied: string[] = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    await client.query('BEGIN');
    try {
      await client.query(m.sql);
      await client.query('INSERT INTO schema_migrations (id, applied_at) VALUES ($1, $2)', [
        m.id,
        new Date().toISOString(),
      ]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw new Error(`Migration ${m.id} failed: ${(err as Error).message}`);
    }
    applied.push(m.id);
  }
  return { applied, schemaVersion: MIGRATIONS.length };
}
