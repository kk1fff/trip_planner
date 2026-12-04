import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { freePort, openTestDb, startServer, TEST_SECRET } from './testutil.js';
import { createTripPlannerMcpServer } from './mcp.js';
import { mintVersionToken, verifyVersionToken } from './auth.js';
import { loadStoreConfig, readSecret, redactUrl } from './store/index.js';

type J = Record<string, any>;
const T0 = Date.UTC(2026, 3, 1, 1, 0);
const H = 3600_000;

// ---------------------------------------------------------------- tokens

test('Version tokens: bound to project and number, tamper-evident, bare numbers refused', () => {
  const t = mintVersionToken('proj-a', 7);
  assert.equal(verifyVersionToken('proj-a', t), 7);
  assert.equal(verifyVersionToken('proj-b', t), null, 'not valid for another project');
  assert.equal(verifyVersionToken('proj-a', t.replace(/^7/, '8')), null, 'number cannot be edited');
  assert.equal(verifyVersionToken('proj-a', t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A')), null, 'signature cannot be edited');
  for (const bad of ['7', '7.', '.abc', '', 'x.y', 7, null, undefined, {}, '-1.abc', '1.5.abc']) {
    assert.equal(verifyVersionToken('proj-a', bad), null, `rejects ${JSON.stringify(bad)}`);
  }
  // HTTP header spellings: quoted and weak validators are the same token
  assert.equal(verifyVersionToken('proj-a', `"${t}"`), 7);
  assert.equal(verifyVersionToken('proj-a', `W/"${t}"`), 7);
});

// ---------------------------------------------------------------- HTTP

async function httpFixture() {
  const srv = await startServer();
  const json = async (res: Response) => ({ status: res.status, headers: res.headers, body: (await res.json().catch(() => null)) as J });
  const call = async (method: string, url: string, body?: unknown, ifMatch?: string) =>
    json(
      await fetch(`${srv.base}${url}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(ifMatch ? { 'If-Match': ifMatch } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    );
  const created = await call('POST', '/api/projects', { name: 'P', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01'] });
  const pid = created.body.id as string;
  const tok = async () => (await call('GET', `/api/projects/${pid}`)).headers.get('x-project-version')!;
  return { srv, call, pid, root: `/api/projects/${pid}`, tok, createdToken: created.headers.get('x-project-version')! };
}

test('HTTP: every project-content write demands If-Match (428) and says which version is current', async () => {
  const f = await httpFixture();
  try {
    assert.equal(verifyVersionToken(f.pid, f.createdToken), 1, 'creating a project returns its token');
    const b = await f.call('POST', `${f.root}/blocks`, { startUtc: T0, endUtc: T0 + H, topic: 'A' }, await f.tok());
    assert.equal(b.status, 201);
    const bid = b.body.id as string;
    const hotelBody = { slot: 'start', localDate: '2026-04-01', name: 'H' };
    const h = await f.call('PUT', `${f.root}/hotels`, hotelBody, await f.tok());

    const writes: Array<[string, string, unknown]> = [
      ['PATCH', f.root, { name: 'x' }],
      ['POST', `${f.root}/plan`, { blocks: [] }],
      ['POST', `${f.root}/blocks`, { startUtc: T0, endUtc: T0 + H, topic: 'x' }],
      ['PATCH', `${f.root}/blocks/${bid}`, { topic: 'x' }],
      ['DELETE', `${f.root}/blocks/${bid}`, undefined],
      ['PUT', `${f.root}/hotels`, hotelBody],
      ['DELETE', `${f.root}/hotels/${h.body.id}`, undefined],
      ['POST', `${f.root}/versions/anything/restore`, {}],
      ['DELETE', f.root, undefined],
    ];
    for (const [m, u, body] of writes) {
      const r = await f.call(m, u, body);
      assert.equal(r.status, 428, `${m} ${u}`);
      assert.equal(r.body.code, 'version_required');
      assert.equal(verifyVersionToken(f.pid, r.body.versionToken), 3, 'the response carries the token to retry with');
    }
    assert.equal((await f.call('GET', f.root)).status, 200);
  } finally {
    await f.srv.stop();
  }
});

test('HTTP: forged, bare-number, foreign and stale tokens are refused with 409 and the current token', async () => {
  const f = await httpFixture();
  try {
    const other = await f.call('POST', '/api/projects', { name: 'Other' });
    const first = await f.call('POST', `${f.root}/blocks`, { startUtc: T0, endUtc: T0 + H, topic: 'A' }, await f.tok());
    const old = await f.tok(); // version 2
    await f.call('PATCH', `${f.root}/blocks/${first.body.id}`, { topic: 'A2' }, old); // -> 3

    const attempts: Array<[string, string]> = [
      ['bare number', '2'],
      ['forged signature', `2.${'A'.repeat(22)}`],
      ['token of another project', other.headers.get('x-project-version')!],
      ['garbage', 'not-a-token'],
    ];
    for (const [label, token] of attempts) {
      const r = await f.call('POST', `${f.root}/blocks`, { startUtc: T0, endUtc: T0 + H, topic: 'x' }, token);
      assert.equal(r.status, 409, label);
      assert.equal(r.body.code, 'conflict', label);
      assert.equal(verifyVersionToken(f.pid, r.body.versionToken), 3, label);
    }

    // genuinely stale but overlapping: same block, base 2 while the block changed in 3
    const stale = await f.call('PATCH', `${f.root}/blocks/${first.body.id}`, { topic: 'lost' }, old);
    assert.equal(stale.status, 409);
    assert.equal(verifyVersionToken(f.pid, stale.body.versionToken), 3);

    // stale but about something else: applied on top (rebase), new token is returned
    const rebased = await f.call('POST', `${f.root}/blocks`, { startUtc: T0 + 2 * H, endUtc: T0 + 3 * H, topic: 'B' }, old);
    assert.equal(rebased.status, 201);
    assert.equal(verifyVersionToken(f.pid, rebased.headers.get('x-project-version')), 4);

    // header spellings
    for (const wrap of [(x: string) => `"${x}"`, (x: string) => `W/"${x}"`]) {
      const spelled = wrap(await f.tok());
      const r = await f.call('PATCH', f.root, { description: spelled }, spelled);
      assert.equal(r.status, 200, spelled);
    }
  } finally {
    await f.srv.stop();
  }
});

test('HTTP: snapshot and every write response expose the version token (header and body)', async () => {
  const f = await httpFixture();
  try {
    const boot = await fetch(`${f.srv.base}${f.root}/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const cookie = boot.headers.getSetCookie()[0].split(';')[0];
    const snap0 = await (await fetch(`${f.srv.base}${f.root}/snapshot`, { headers: { Cookie: cookie } })).json() as J;
    assert.equal(verifyVersionToken(f.pid, snap0.versionToken), snap0.currentVersionNum);
    const w = await f.call('POST', `${f.root}/blocks`, { startUtc: T0, endUtc: T0 + H, topic: 'A' }, snap0.versionToken);
    assert.equal(verifyVersionToken(f.pid, w.headers.get('x-project-version')), snap0.currentVersionNum + 1);
    const snap1 = await (await fetch(`${f.srv.base}${f.root}/snapshot`, { headers: { Cookie: cookie } })).json() as J;
    assert.equal(snap1.versionToken, w.headers.get('x-project-version'));
  } finally {
    await f.srv.stop();
  }
});

// ---------------------------------------------------------------- MCP

test('MCP: write tools require a valid baseVersion; stale overlapping edits conflict, disjoint ones rebase', async () => {
  const db = await openTestDb();
  try {
    const p = await db.createProject({ name: 'Tokyo', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01'] });
    const server = createTripPlannerMcpServer({ projectId: p.id }, { store: db.store, hub: db.hub });
    const client = new Client({ name: 'pre-test', version: '1' });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(s), client.connect(c)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text?: string }> };
      const text = r.content[0]?.text ?? '';
      try {
        return JSON.parse(text) as J;
      } catch {
        return { error: text } as J;
      }
    };
    const blockArgs = (topic: string, startTime: string, endTime: string) => ({ date: '2026-04-01', startTime, endTime, topic });

    // reads hand out the token
    const plan = await call('get_project_plan', {});
    assert.equal(verifyVersionToken(p.id, plan.projectVersion), 1);

    // missing: the schema refuses the call outright
    assert.match((await call('create_block', blockArgs('x', '09:00', '10:00'))).error, /baseVersion/);

    // bare number, forged, and another project's token: refused with the current token, nothing written
    const other = await db.createProject({ name: 'Other' });
    for (const bad of ['1', `1.${'A'.repeat(22)}`, mintVersionToken(other.id, 1)]) {
      const r = await call('create_block', { ...blockArgs('x', '09:00', '10:00'), baseVersion: bad });
      assert.equal(r.code, 'conflict');
      assert.equal(verifyVersionToken(p.id, r.projectVersion), 1);
    }
    assert.equal((await db.listBlocks(p.id)).length, 0);

    // a good one writes and returns the next token
    const a = await call('create_block', { ...blockArgs('A', '09:00', '10:00'), baseVersion: plan.projectVersion });
    assert.ok(!a.error, a.error);
    assert.equal(verifyVersionToken(p.id, a.projectVersion), 2);
    const blockId = (await db.listBlocks(p.id))[0].id;

    // the user edits A through the store; the agent still holds the old token
    await db.store.updateBlock({ baseVersion: 2 }, blockId, { topic: 'A by user' }, { actor: 'user', action: 'update_block' });
    const clash = await call('augment_block', { blockId, topic: 'A by agent', baseVersion: a.projectVersion });
    assert.equal(clash.code, 'conflict');
    assert.equal(verifyVersionToken(p.id, clash.projectVersion), 3);
    assert.equal((await db.getBlock(blockId))!.topic, 'A by user', 'the user edit survived');

    // ...but an unrelated stale write still goes through
    const unrelated = await call('create_block', { ...blockArgs('B', '11:00', '12:00'), baseVersion: a.projectVersion });
    assert.ok(!unrelated.error, unrelated.error);
    assert.equal(verifyVersionToken(p.id, unrelated.projectVersion), 4);

    // bulk replacement from a stale base always conflicts
    const bulk = await call('build_full_plan', { blocks: [blockArgs('Z', '13:00', '14:00')], baseVersion: a.projectVersion });
    assert.equal(bulk.code, 'conflict');

    await Promise.all([client.close(), server.close()]);
  } finally {
    await db.close();
  }
});

// ---------------------------------------------------------------- startup

test('Startup: the port answers 503 until the database is ready, and never serves data meanwhile', async () => {
  const port = await freePort();
  const dead = await freePort(); // nothing listens here
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      SESSION_SECRET: TEST_SECRET,
      DATABASE_URL: `postgres://trip:trip@127.0.0.1:${dead}/trip`,
      DATABASE_CONNECT_TIMEOUT_MS: '60000',
    },
    stdio: 'ignore',
  });
  try {
    let health: Response | null = null;
    for (let i = 0; i < 100 && !health; i++) {
      try {
        health = await fetch(`http://127.0.0.1:${port}/api/health`);
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.ok(health, 'the server listens even though the database is unreachable');
    assert.equal(health.status, 503);
    assert.equal(((await health.json()) as J).ok, false);
    const api = await fetch(`http://127.0.0.1:${port}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(api.status, 503);
    const mcp = await fetch(`http://127.0.0.1:${port}/mcp?project=abc`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(mcp.status, 503);
  } finally {
    child.kill();
  }
});

test('Startup: a missing DATABASE_URL stops the server with a clear message', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(await freePort()), SESSION_SECRET: TEST_SECRET };
  delete env.DATABASE_URL;
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve(null);
    }, 20_000);
    child.once('exit', (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  assert.notEqual(code, null, 'exits on its own');
  assert.notEqual(code, 0);
  assert.match(out, /DATABASE_URL is not set/);
});

// ---------------------------------------------------------------- config

test('Config: connection settings come from the environment only; secrets can come from files', () => {
  assert.throws(() => loadStoreConfig({}), /DATABASE_URL is not set/);
  const base = loadStoreConfig({ DATABASE_URL: 'postgres://u@h:5432/d' });
  assert.equal(base.directUrl, 'postgres://u@h:5432/d', 'direct URL defaults to the main one');
  assert.equal(base.poolMax, 10);

  const tuned = loadStoreConfig({
    DATABASE_URL: 'postgres://u@pooler:6432/d',
    DATABASE_DIRECT_URL: 'postgres://u@db:5432/d',
    DATABASE_POOL_MAX: '3',
    DATABASE_CONNECT_TIMEOUT_MS: '1500',
  });
  assert.deepEqual([tuned.databaseUrl, tuned.directUrl, tuned.poolMax, tuned.connectTimeoutMs], ['postgres://u@pooler:6432/d', 'postgres://u@db:5432/d', 3, 1500]);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-secret-'));
  try {
    const f = path.join(dir, 'pw');
    fs.writeFileSync(f, 's3cret\n');
    assert.equal(loadStoreConfig({ DATABASE_URL: 'postgres://u@h/d', DATABASE_PASSWORD_FILE: f }).password, 's3cret', 'trailing newline trimmed');
    assert.equal(readSecret({ X: 'inline', X_FILE: f }, 'X'), 's3cret', 'file wins over inline');
    assert.equal(readSecret({ X: 'inline' }, 'X'), 'inline');
    assert.equal(readSecret({}, 'X'), undefined);
    fs.writeFileSync(f, Buffer.from([0xff, 0x0a, 0x00, 0x41]));
    assert.equal(readSecret({ X_FILE: f }, 'X', { raw: true }), Buffer.from([0xff, 0x0a, 0x00, 0x41]).toString('latin1'), 'raw secrets keep every byte');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(() => readSecret({ X_FILE: '/nonexistent/secret' }, 'X'));
});

test('Config: passwords never reach logs', () => {
  assert.equal(redactUrl('postgres://trip:hunter2@db:5432/trip?sslmode=require'), 'postgres://trip@db:5432/trip');
  assert.ok(!redactUrl('postgres://trip:hunter2@db:5432/trip').includes('hunter2'));
  assert.equal(redactUrl('not a url'), '<unparseable DATABASE_URL>');
});
