import { loadStoreConfig, type StoreConfig } from './config.js';
import { runSqliteImport, type ImportReport } from './import/sqliteImport.js';
import { runMigrations, withStartupLock } from './postgres/migrate.js';
import { checkServerVersion, createPools, waitForDatabase } from './postgres/pool.js';
import { PostgresStore } from './postgres/store.js';
import type { Store } from './types.js';

/** The ONLY module application code may import from `server/store/` (design doc, section 3). */
export * from './types.js';
export { loadStoreConfig, redactUrl, readSecret, type StoreConfig } from './config.js';
export type { ImportReport } from './import/sqliteImport.js';

export type StartupStage = 'connecting' | 'migrating' | 'importing' | 'ready';

export interface OpenStoreOptions {
  config?: StoreConfig;
  /** Folder that may hold the legacy `trip_planner.db` (read-only is fine). */
  sqliteImportDir?: string;
  onStage?: (stage: StartupStage) => void;
}

export interface OpenedStore {
  store: Store;
  startup: { schemaVersion: number; serverVersion: string; import: ImportReport };
}

/**
 * Connects (with retry), checks the server version, migrates, runs the one-time SQLite import
 * if due, and returns the ready store. Throws a redacted, human-readable error otherwise.
 */
export async function openStore(opts: OpenStoreOptions = {}): Promise<OpenedStore> {
  const cfg = opts.config ?? loadStoreConfig();
  const stage = opts.onStage ?? (() => {});
  const pools = createPools(cfg);
  try {
    stage('connecting');
    await waitForDatabase(pools.direct, cfg);
    const serverVersion = await checkServerVersion(pools.direct);

    const { schemaVersion, importReport } = await withStartupLock(pools.direct, async (client) => {
      stage('migrating');
      const m = await runMigrations(client);
      stage('importing');
      const importReport = await runSqliteImport(client, opts.sqliteImportDir);
      return { schemaVersion: m.schemaVersion, importReport };
    });

    stage('ready');
    return {
      store: new PostgresStore(pools, schemaVersion),
      startup: { schemaVersion, serverVersion, import: importReport },
    };
  } catch (err) {
    await pools.close();
    throw err;
  }
}
