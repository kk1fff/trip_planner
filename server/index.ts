import { createApp, type AppRuntime } from './app.js';
import { getSecret } from './auth.js';
import { createEventHub } from './events.js';
import { getSnapshot } from './snapshot.js';
import { loadStoreConfig, openStore, redactUrl } from './store/index.js';

const PORT = Number(process.env.PORT || 3001);

const rt: AppRuntime = {
  port: PORT,
  stage: 'connecting',
  store: null,
  hub: createEventHub({
    getSnapshot: (sessionId) => getSnapshot(rt.store!, sessionId),
    touchSession: (sessionId) => rt.store!.touchSession(sessionId),
  }),
};

const app = createApp(rt);

// The HTTP port opens first so the platform healthcheck can see "starting" (503) while Postgres
// is reached, migrated and (once) imported from the legacy SQLite file.
const httpServer = app.listen(PORT, '0.0.0.0', () => {
  console.log(`TripCanvas Server listening on http://localhost:${PORT}`);
  console.log(`MCP Streamable HTTP endpoint: http://localhost:${PORT}/mcp`);
});

async function start(): Promise<void> {
  try {
    getSecret(); // fail fast on a missing production secret
    const config = loadStoreConfig();
    console.log(`Database: ${redactUrl(config.databaseUrl)}`);
    const opened = await openStore({
      config,
      sqliteImportDir: process.env.SQLITE_IMPORT_DIR || undefined,
      onStage: (stage) => {
        rt.stage = stage;
        if (stage !== 'ready') console.log(`Startup: ${stage}...`);
      },
    });
    rt.store = opened.store;
    rt.startup = opened.startup;
    rt.stage = 'ready';
    const imp = opened.startup.import;
    console.log(
      `Ready (schema v${opened.startup.schemaVersion}, postgres ${opened.startup.serverVersion}, sqlite import: ${imp.status}${
        imp.counts ? ` ${JSON.stringify(imp.counts)}` : ''
      })`
    );
    if (imp.status === 'skipped_nonempty') console.warn(`SQLite import skipped: ${imp.note}`);
  } catch (err) {
    rt.stage = 'error';
    rt.error = (err as Error).message;
    console.error(`Startup failed: ${rt.error}`);
    // Give the platform one healthcheck window to report the failure, then exit non-zero so the
    // supervisor restarts us (or rolls the deployment back).
    setTimeout(() => process.exit(1), 2000).unref();
  }
}
void start();

function shutdown(signal: string) {
  console.log(`Received ${signal}, shutting down TripCanvas...`);
  httpServer.close(async () => {
    await rt.store?.close().catch(() => {});
    process.exit(0);
  });
  // Open SSE streams would keep the server from closing.
  httpServer.closeAllConnections?.();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
