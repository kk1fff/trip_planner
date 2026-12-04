import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitUp(base: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

function cookiePair(res: Response): string {
  const raw = res.headers.getSetCookie();
  assert.equal(raw.length, 1, 'expected exactly one Set-Cookie');
  return raw[0].split(';')[0];
}

test('HTTP: project-first URLs, signed HttpOnly session cookie, reuse/renew, isolation, legacy claim', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tripcanvas-http-test-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, DATA_DIR: tmpDir, PORT: String(port) },
    stdio: 'ignore',
  });

  try {
    await waitUp(base);
    const json = (r: Response) => r.json() as Promise<Record<string, any>>;
    const post = (url: string, body: unknown, cookie?: string) =>
      fetch(`${base}${url}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        body: JSON.stringify(body ?? {}),
      });

    // create two projects (no user, no session needed)
    const pA = await json(await post('/api/projects', { name: 'A' }));
    const pB = await json(await post('/api/projects', { name: 'B' }));
    assert.match(pA.id, /^[0-9a-f-]{36}$/);
    assert.equal(pA.sessionId, undefined);

    // unknown project / bad id
    assert.equal((await fetch(`${base}/api/projects/nope_nope`)).status, 404);
    assert.equal((await fetch(`${base}/api/projects/${encodeURIComponent('a b')}`)).status, 400);

    // no cookie => session-scoped endpoints are 401
    assert.equal((await fetch(`${base}/api/projects/${pA.id}/snapshot`)).status, 401);
    assert.equal((await fetch(`${base}/api/projects/${pA.id}/events`)).status, 401);

    // bootstrap creates a session + HttpOnly, SameSite, path-limited cookie; id never in URL
    const boot1 = await post(`/api/projects/${pA.id}/session`, { tz: 'Asia/Tokyo' });
    const sc = boot1.headers.getSetCookie()[0];
    assert.match(sc, /HttpOnly/i);
    assert.match(sc, /SameSite=Lax/i);
    assert.match(sc, /Path=\/api/);
    const b1 = await json(boot1);
    assert.equal(b1.created, true);
    assert.equal(b1.session.projectId, pA.id);
    const cookieA = cookiePair(boot1);

    // reuse the cookie: same session, no new Set-Cookie
    const boot2 = await post(`/api/projects/${pA.id}/session`, {}, cookieA);
    assert.equal(boot2.headers.getSetCookie().length, 0);
    const b2 = await json(boot2);
    assert.equal(b2.created, false);
    assert.equal(b2.session.sessionId, b1.session.sessionId);

    // snapshot works with the cookie
    const snap = await json(await fetch(`${base}/api/projects/${pA.id}/snapshot`, { headers: { Cookie: cookieA } }));
    assert.equal(snap.project.id, pA.id);
    assert.equal(snap.session.sessionId, b1.session.sessionId);

    // the bare session id (what MCP uses) is NOT a browser credential, nor is a forged/other-project cookie
    const name = cookieA.split('=')[0];
    const forged = `${name}=${b1.session.sessionId}.AAAA`;
    assert.equal((await fetch(`${base}/api/projects/${pA.id}/snapshot`, { headers: { Cookie: forged } })).status, 401);
    const bare = `${name}=${b1.session.sessionId}`;
    assert.equal((await fetch(`${base}/api/projects/${pA.id}/snapshot`, { headers: { Cookie: bare } })).status, 401);
    // cookie value replayed under project B's cookie name must not authenticate
    const value = cookieA.slice(cookieA.indexOf('=') + 1);
    const replay = `tc_s_${pB.id}=${value}`;
    assert.equal((await fetch(`${base}/api/projects/${pB.id}/snapshot`, { headers: { Cookie: replay } })).status, 401);
    // invalid cookie on bootstrap => a NEW session is created
    const boot3 = await post(`/api/projects/${pA.id}/session`, {}, forged);
    assert.equal((await json(boot3)).created, true);

    // project data routes are project-scoped: a block id from project A cannot be touched via project B
    const blk = await json(
      await post(`/api/projects/${pA.id}/blocks`, { kind: 'activity', startUtc: 1000, endUtc: 2000, topic: 'x' })
    );
    const wrong = await fetch(`${base}/api/projects/${pB.id}/blocks/${blk.id}`, { method: 'DELETE' });
    assert.equal(wrong.status, 404);
    const state = await fetch(`${base}/api/projects/${pA.id}/session/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ selectedNodes: [`blk:${blk.id}`] }),
    });
    assert.equal(state.status, 200);
    assert.deepEqual((await json(state)).selectedNodes, [`blk:${blk.id}`]);

    // browser activity renews the session AND slides the cookie; an expired one is 401 and re-bootstraps
    {
      const raw = new DatabaseSync(path.join(tmpDir, 'trip_planner.db'));
      try {
        const aged = Date.now() + 60_000;
        raw.prepare('UPDATE sessions SET expires_at = ? WHERE session_id = ?').run(aged, b1.session.sessionId);
        const r = await fetch(`${base}/api/projects/${pA.id}/snapshot`, { headers: { Cookie: cookieA } });
        assert.equal(r.status, 200);
        assert.equal(r.headers.getSetCookie().length, 1, 'cookie is re-issued when the session is renewed');
        const row = raw.prepare('SELECT expires_at FROM sessions WHERE session_id = ?').get(b1.session.sessionId) as { expires_at: number };
        assert.ok(Number(row.expires_at) > aged + 24 * 3600 * 1000);

        raw.prepare('UPDATE sessions SET expires_at = ? WHERE session_id = ?').run(Date.now() - 1000, b1.session.sessionId);
        const expired = await fetch(`${base}/api/projects/${pA.id}/snapshot`, { headers: { Cookie: cookieA } });
        assert.equal(expired.status, 401);
        assert.equal((await json(expired)).code, 'no_session');
        const reboot = await post(`/api/projects/${pA.id}/session`, {}, cookieA);
        const rb = await json(reboot);
        assert.equal(rb.created, true);
        assert.notEqual(rb.session.sessionId, b1.session.sessionId);
      } finally {
        raw.close();
      }
    }

    // old-style session routes are gone
    assert.equal((await fetch(`${base}/api/sessions/anything/snapshot`)).status, 404);

    // project deletion
    const del = await fetch(`${base}/api/projects/${pB.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal((await fetch(`${base}/api/projects/${pB.id}`)).status, 404);

    // legacy claim of an unknown key
    assert.equal((await post('/api/legacy/sessions/sess_unknown/claim', {})).status, 404);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
