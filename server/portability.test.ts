import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import { createTestDatabase, TEST_ADMIN_URL, testStoreConfig } from './testutil.js';
import { openStore } from './store/index.js';
import { checkServerVersion } from './store/postgres/pool.js';

// R-DB-1 criteria that are checkable without special infrastructure. TLS and pooler runs are in
// scripts/portability.sh (they re-run the whole suite under different environment variables).

const fakePool = (versionNum: string) => ({ query: async () => ({ rows: [{ v: versionNum }] }) }) as unknown as pg.Pool;

test('R-DB-1 #3: the server version is checked at startup (refuse below 17, warn above, accept 17)', async () => {
  assert.equal(await checkServerVersion(fakePool('170004')), '170004');
  await assert.rejects(checkServerVersion(fakePool('160009')), /requires major version 17/);
  await assert.rejects(checkServerVersion(fakePool('140000')), /requires major version 17/);
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => void warnings.push(a.join(' '));
  try {
    assert.equal(await checkServerVersion(fakePool('180001')), '180001');
  } finally {
    console.warn = orig;
  }
  assert.match(warnings.join('\n'), /newer than the tested major 17/);
});

test('R-DB-1 #3: against a real server the check returns its actual version number', async () => {
  const pool = new pg.Pool({ connectionString: TEST_ADMIN_URL, max: 1 });
  try {
    const v = await checkServerVersion(pool);
    assert.match(v, /^17\d{4}$/);
  } finally {
    await pool.end();
  }
});

test('R-DB-1 #4: migrations and runtime SQL contain no privileged statements', () => {
  const FORBIDDEN = [
    /\bCREATE\s+EXTENSION\b/i, /\bCREATE\s+ROLE\b/i, /\bALTER\s+ROLE\b/i, /\bALTER\s+SYSTEM\b/i,
    /\bCREATE\s+DATABASE\b/i, /\bCREATE\s+TABLESPACE\b/i, /\bCOPY\b[^;]*\b(FROM|TO)\s+('|PROGRAM|STDIN\s+PROGRAM)/i,
    /\bpg_read_file\b/i, /\bpg_ls_dir\b/i, /\blo_import\b/i, /\bSET\s+(SESSION\s+)?ROLE\b/i, /\bpg_advisory_lock\b(?!.*xact)/i,
  ];
  const dir = path.resolve(import.meta.dirname, 'store');
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.ts')) files.push(p);
    }
  };
  walk(dir);
  const offenders: string[] = [];
  for (const f of files) {
    // the startup lock is the one session-level advisory lock; it runs on the DIRECT connection
    const src = fs.readFileSync(f, 'utf8');
    for (const re of FORBIDDEN) {
      if (re.test(src) && !(re.source.includes('pg_advisory_lock') && f.endsWith(path.join('postgres', 'migrate.ts')))) {
        offenders.push(`${path.relative(dir, f)}: ${re}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test('R-DB-1 #4: the schema migrates, imports and serves as a non-superuser that owns only its database', async () => {
  const tdb = await createTestDatabase(); // only used to learn the admin host; dropped below
  const role = `tc_app_${crypto.randomBytes(4).toString('hex')}`;
  const dbName = `tc_np_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: TEST_ADMIN_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'pw' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
    await admin.query(`CREATE DATABASE ${dbName} OWNER ${role}`);
    const u = new URL(TEST_ADMIN_URL);
    u.username = role;
    u.password = 'pw';
    u.pathname = `/${dbName}`;
    const { store, startup } = await openStore({ config: testStoreConfig(u.toString()) });
    try {
      assert.equal(startup.import.status, 'fresh_install');
      const p = await store.createProject({ name: 'as non-superuser', actor: 'user' });
      const b = await store.createBlock({ baseVersion: 1 }, p.id, { startUtc: 1, endUtc: 2, topic: 'x' }, { actor: 'user', action: 'create_block' });
      assert.equal(b.newVersion, 2);
    } finally {
      await store.close();
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
    await tdb.drop();
  }
});

test('Startup: while Postgres is unreachable the reason is logged, not swallowed', async () => {
  const { waitForDatabase } = await import('./store/postgres/pool.js');
  const pool = new pg.Pool({ connectionString: 'postgres://trip:secretpw@127.0.0.1:1/trip', max: 1 });
  const lines: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => void lines.push(a.join(' '));
  try {
    await assert.rejects(
      waitForDatabase(pool, { databaseUrl: 'postgres://trip:secretpw@127.0.0.1:1/trip', directUrl: '', poolMax: 1, connectTimeoutMs: 600 }),
      /Cannot reach Postgres/
    );
  } finally {
    console.warn = orig;
    await pool.end();
  }
  assert.ok(lines.some((l) => /not reachable yet at postgres:\/\/trip@127\.0\.0\.1:1\/trip: .*ECONNREFUSED/.test(l)), lines.join('\n'));
  assert.ok(!lines.join('\n').includes('secretpw'), 'the password is never logged');
});

test('Config: a password supplied separately from the URL (DATABASE_PASSWORD / _FILE) is actually used', async () => {
  const role = `tc_pw_${crypto.randomBytes(4).toString('hex')}`;
  const dbName = `tc_pw_${crypto.randomBytes(4).toString('hex')}`;
  const password = 'p@ss/w:rd#with?odd&chars'; // characters that need URL escaping
  const admin = new pg.Client({ connectionString: TEST_ADMIN_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER`);
    await admin.query(`CREATE DATABASE ${dbName} OWNER ${role}`);
    const u = new URL(TEST_ADMIN_URL);
    u.username = role;
    u.password = '';
    u.pathname = `/${dbName}`;
    const noPasswordUrl = u.toString();
    const { store } = await openStore({ config: { ...testStoreConfig(noPasswordUrl), password } });
    try {
      assert.equal((await store.createProject({ name: 'via separate password', actor: 'user' })).name, 'via separate password');
    } finally {
      await store.close();
    }
    // without the separate password the same URL must be refused (proves the role really needs one)
    await assert.rejects(openStore({ config: { ...testStoreConfig(noPasswordUrl), connectTimeoutMs: 500 } }), /Cannot reach Postgres/);
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
  }
});
