import crypto from 'node:crypto';
import net from 'node:net';
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import pg from 'pg';
import type { MapSnapshotInput } from './domain/mapSnapshot.js';
import { createEventHub, type EventHub } from './events.js';
import { mintVersionToken } from './auth.js';
import { getSnapshot } from './snapshot.js';
import {
  openStore,
  type PlanInput,
  type Precondition,
  type Store,
  type StoreConfig,
} from './store/index.js';
import type { SessionPatch } from './domain/sessions.js';
import type { BlockPatch, NewBlockInput } from './domain/blocks.js';
import type { HotelInput } from './domain/hotels.js';
import type { ProjectPatch } from './domain/projects.js';
import type { VersionActor } from '../shared/types.js';

/** Admin connection used to create a throwaway database per test file / server. */
export const TEST_ADMIN_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://trip:trip@127.0.0.1:54329/postgres';

export const TEST_SECRET = 'a-test-secret-that-is-long-enough';
// In-process tests mint and verify tokens with the same secret the spawned servers get.
process.env.SESSION_SECRET ??= TEST_SECRET;

export interface TestDatabase {
  url: string;
  drop(): Promise<void>;
}

/** Creates an empty, uniquely named database. Fails loudly if Postgres is not reachable. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const name = `t_${crypto.randomBytes(8).toString('hex')}`;
  const admin = new pg.Client({ connectionString: TEST_ADMIN_URL });
  try {
    await admin.connect();
  } catch (err) {
    throw new Error(
      `Test Postgres is not reachable at ${TEST_ADMIN_URL.replace(/:[^:@/]*@/, ':***@')}: ${(err as Error).message}. ` +
        'Run `npm run pretest` (starts it with Docker) or set TEST_DATABASE_URL.'
    );
  }
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const u = new URL(TEST_ADMIN_URL);
  u.pathname = `/${name}`;
  return {
    url: u.toString(),
    async drop() {
      const a = new pg.Client({ connectionString: TEST_ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

/**
 * Portability runs (R-DB-1) put a transaction-mode pooler in front of the application's queries:
 * set TEST_POOLER_URL to the pooler's address and `DATABASE_URL` goes through it while
 * `DATABASE_DIRECT_URL` stays direct. Nothing else about the tests changes.
 */
export function pooledUrl(directUrl: string): string {
  const pooler = process.env.TEST_POOLER_URL;
  if (!pooler) return directUrl;
  const u = new URL(directUrl);
  const p = new URL(pooler);
  u.host = p.host;
  if (p.username) u.username = p.username;
  if (p.password) u.password = p.password;
  return u.toString();
}

export function testStoreConfig(url: string): StoreConfig {
  return { databaseUrl: pooledUrl(url), directUrl: url, poolMax: 5, connectTimeoutMs: 10_000 };
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

export const UNCONDITIONAL: Precondition = { unconditional: true, reason: 'test setup' };

/**
 * A real store over a throwaway Postgres database, plus `db`: a thin, test-only convenience
 * layer with the shape of the old synchronous module (setup calls are unconditional). Tests
 * that exercise preconditions use `store` directly.
 */
export async function openTestDb(opts?: { sqliteImportDir?: string; keep?: boolean }) {
  const tdb = await createTestDatabase();
  const opened = await openStore({
    config: testStoreConfig(tdb.url),
    sqliteImportDir: opts?.sqliteImportDir,
  });
  const store = opened.store;
  const raw = new pg.Pool({ connectionString: tdb.url, max: 2 });
  const hub: EventHub = createEventHub({
    getSnapshot: (id) => getSnapshot(store, id),
    touchSession: (id) => store.touchSession(id),
  });
  const actorOf = (v?: string): VersionActor => (v === 'agent' ? 'agent' : 'user');

  const db = {
    store,
    hub,
    url: tdb.url,
    startup: opened.startup,
    /** Direct SQL for assertions and for faking the passage of time. */
    sql: (text: string, params?: unknown[]) => raw.query(text, params),
    // projects
    createProject: store.createProject.bind(store),
    getProject: store.getProject.bind(store),
    updateProject: async (id: string, patch: ProjectPatch) =>
      (await store.updateProject(UNCONDITIONAL, id, patch, { actor: 'user', action: 'update_project' })).project,
    deleteProject: (id: string) => store.deleteProject(UNCONDITIONAL, id),
    currentVersion: (id: string) => store.getCurrentVersion(id),
    tokenFor: async (projectId: string) =>
      mintVersionToken(projectId, (await store.getCurrentVersion(projectId)) ?? 0),
    // blocks / hotels
    listBlocks: store.listBlocks.bind(store),
    getBlock: store.getBlock.bind(store),
    listHotels: store.listHotels.bind(store),
    getHotel: store.getHotel.bind(store),
    createBlock: async (input: NewBlockInput & { projectId: string }) => {
      const { projectId, ...rest } = input;
      return (await store.createBlock(UNCONDITIONAL, projectId, rest, { actor: actorOf(rest.updatedBy), action: 'create_block' })).block;
    },
    updateBlock: async (id: string, patch: BlockPatch) =>
      (await store.updateBlock(UNCONDITIONAL, id, patch, { actor: actorOf(patch.updatedBy), action: 'update_block' }))?.block ?? null,
    deleteBlock: async (id: string) => {
      const r = await store.deleteBlock(UNCONDITIONAL, id, { actor: 'user', action: 'delete_block' });
      return r ? { deleted: true, projectId: r.projectId } : { deleted: false };
    },
    upsertDayHotel: async (input: HotelInput & { projectId: string }) => {
      const { projectId, ...rest } = input;
      return (await store.upsertDayHotel(UNCONDITIONAL, projectId, rest, { actor: 'user', action: 'set_day_hotel' })).hotel;
    },
    deleteDayHotel: async (id: string) => {
      const r = await store.deleteDayHotel(UNCONDITIONAL, id, { actor: 'user', action: 'delete_day_hotel' });
      return r ? { deleted: true, projectId: r.projectId } : { deleted: false };
    },
    replaceProjectPlan: async (projectId: string, plan: PlanInput) => {
      const { newVersion: _n, ...rest } = await store.replacePlan(UNCONDITIONAL, projectId, plan);
      return rest;
    },
    // history
    listProjectVersions: store.listVersions.bind(store),
    getProjectVersion: store.getVersion.bind(store),
    saveProjectCheckpoint: store.saveCheckpoint.bind(store),
    branchProjectFromVersion: store.branchProject.bind(store),
    restoreProjectVersion: async (
      projectId: string,
      versionId: string,
      actor: VersionActor = 'user',
      actionOverride?: 'restore_version' | 'undo' | 'redo'
    ) => {
      const r = await store.restoreVersion(UNCONDITIONAL, projectId, versionId, {
        actor,
        action: actionOverride ?? 'restore_version',
        actionOverride,
      });
      return { restoredVersion: r.restoredVersion, newVersion: r.newVersionSummary };
    },
    getSnapshot: (sessionId: string) => getSnapshot(store, sessionId),
    // sessions
    createSession: store.createSession.bind(store),
    getSession: store.getSession.bind(store),
    touchSession: store.touchSession.bind(store),
    renewSession: store.renewSession.bind(store),
    deleteSession: store.deleteSession.bind(store),
    purgeExpiredSessions: store.purgeExpiredSessions.bind(store),
    listProjectSessions: store.listProjectSessions.bind(store),
    updateSessionState: (id: string, patch: SessionPatch) => store.updateSessionState(id, patch),
    claimLegacySessionKey: store.claimLegacySessionKey.bind(store),
    upsertSessionMapSnapshot: (id: string, input: MapSnapshotInput) => store.upsertMapSnapshot(id, input),
    getSessionMapSnapshot: store.getMapSnapshot.bind(store),
    async close() {
      await store.close();
      await raw.end();
      await tdb.drop();
    },
  };
  return db;
}

export type TestDb = Awaited<ReturnType<typeof openTestDb>>;

export interface TestServer {
  base: string;
  /** The throwaway database this server runs against. */
  databaseUrl: string;
  stop: () => Promise<void>;
  /** Stops the process but keeps the database (for restart/persistence tests). */
  stopKeepingData: () => Promise<void>;
}

/** Spawns the real server (tsx) against a throwaway Postgres database. */
export async function startServer(
  extraEnv: Record<string, string> = {},
  opts?: { databaseUrl?: string }
): Promise<TestServer> {
  const owned = opts?.databaseUrl ? null : await createTestDatabase();
  const databaseUrl = opts?.databaseUrl ?? owned!.url;
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: pooledUrl(databaseUrl),
      DATABASE_DIRECT_URL: databaseUrl,
      SESSION_SECRET: TEST_SECRET,
      PORT: String(port),
      ...extraEnv,
    },
    stdio: 'ignore',
  });
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch {
      // not up yet
    }
    if (i > 300) {
      child.kill();
      await owned?.drop();
      throw new Error('server did not start');
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const kill = async () => {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill();
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      await exited;
      clearTimeout(timer);
    }
  };
  return {
    base,
    databaseUrl,
    stop: async () => {
      await kill();
      await owned?.drop();
    },
    stopKeepingData: kill,
  };
}

/** Tiny HTTP stub standing in for Nominatim / OSRM. */
export async function startStub(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void>; hits: string[] }> {
  const hits: string[] = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url ?? '');
    handler(req, res);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((r) => srv.close(() => r())),
  };
}
