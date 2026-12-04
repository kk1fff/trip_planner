import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { startServer, startStub, type TestServer } from './testutil.js';

type J = Record<string, any>;

/**
 * Writes must name the project version they are based on. This client plays a well-behaved
 * caller that has just read the project (it asks the server for the current token first);
 * tests of the precondition rules themselves pass `headers` explicitly.
 */
function client(base: string) {
  const call = async (method: string, url: string, body?: unknown, cookie?: string, headers?: Record<string, string>) => {
    const projectId = /^\/api\/projects\/([^/?]+)/.exec(url)?.[1];
    const isWrite = method !== 'GET' && method !== 'HEAD';
    let ifMatch: Record<string, string> = {};
    if (isWrite && projectId && !(headers && 'If-Match' in headers)) {
      const tok = (await fetch(`${base}/api/projects/${projectId}`)).headers.get('x-project-version');
      if (tok) ifMatch = { 'If-Match': tok };
    }
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...ifMatch, ...(headers ?? {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not json
    }
    return { res, status: res.status, json: json as J, text };
  };
  return {
    call,
    get: (u: string, c?: string) => call('GET', u, undefined, c),
    post: (u: string, b?: unknown, c?: string) => call('POST', u, b ?? {}, c),
    patch: (u: string, b?: unknown, c?: string) => call('PATCH', u, b ?? {}, c),
    put: (u: string, b?: unknown, c?: string) => call('PUT', u, b ?? {}, c),
    del: (u: string, c?: string) => call('DELETE', u, undefined, c),
  };
}

const T0 = Date.UTC(2026, 3, 1, 1, 0); // 2026-04-01 10:00 JST
const H = 3600_000;

test('REST: blocks, hotels, plan, project patch/delete, versions, checkpoints, restore, branch', async () => {
  const srv = await startServer();
  try {
    const api = client(srv.base);
    const p = (await api.post('/api/projects', { name: 'Trip', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01', '2026-04-02'] })).json;
    const pid = p.id as string;
    const root = `/api/projects/${pid}`;

    // --- blocks ---
    const bad = await api.post(`${root}/blocks`, { startUtc: 'soon', endUtc: T0 + H, topic: 'x' });
    assert.equal(bad.status, 400, 'startUtc must be a finite number');
    assert.equal((await api.post(`${root}/blocks`, { startUtc: T0, endUtc: T0 + H, topic: 'x', lat: 123 })).status, 400, 'lat out of range');

    const b1 = await api.post(`${root}/blocks`, { startUtc: T0, endUtc: T0 + H, topic: 'Temple', lat: 35.7, lng: 139.8, category: 'sightseeing' });
    assert.equal(b1.status, 201);
    assert.equal(b1.json.topic, 'Temple');
    assert.equal(b1.json.updatedBy, 'user');
    const b2 = await api.post(`${root}/blocks`, { startUtc: T0 + 2 * H, endUtc: T0 + 3 * H, topic: 'Lunch', category: 'food' });
    const tr = await api.post(`${root}/blocks`, { kind: 'transition', startUtc: T0 + H, endUtc: T0 + 2 * H, topic: 'Walk', travelMode: 'walking' });
    assert.equal(tr.json.kind, 'transition');

    const patched = await api.patch(`${root}/blocks/${b1.json.id}`, { topic: 'Senso-ji', action: 'move_block', endUtc: T0 + 90 * 60_000 });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.topic, 'Senso-ji');
    assert.equal(patched.json.endUtc, T0 + 90 * 60_000);
    assert.equal((await api.patch(`${root}/blocks/nope`, { topic: 'x' })).status, 404);

    // blocks of another project are not reachable through this project's URL
    const other = (await api.post('/api/projects', { name: 'Other' })).json;
    assert.equal((await api.patch(`/api/projects/${other.id}/blocks/${b1.json.id}`, { topic: 'hijack' })).status, 404);
    assert.equal((await api.del(`/api/projects/${other.id}/blocks/${b1.json.id}`)).status, 404);

    // --- hotels ---
    const hot = await api.put(`${root}/hotels`, { slot: 'start', localDate: '2026-04-01', localTimezone: 'Asia/Tokyo', localTime: '08:00', name: 'Hotel A', lat: 35.6, lng: 139.7 });
    assert.equal(hot.status, 200);
    assert.equal(hot.json.name, 'Hotel A');
    assert.equal(hot.json.instantUtc, Date.UTC(2026, 2, 31, 23, 0));
    const hot2 = await api.put(`${root}/hotels`, { slot: 'start', localDate: '2026-04-01', localTimezone: 'Asia/Tokyo', name: 'Hotel B' });
    assert.equal(hot2.json.id, hot.json.id, 'same slot+date upserts');
    assert.equal(hot2.json.name, 'Hotel B');
    assert.equal((await api.put(`${root}/hotels`, { slot: 'end', localDate: '2026-04-01', name: '  ' })).status, 400, 'name required');
    assert.equal((await api.put(`${root}/hotels`, { slot: 'end', localDate: 'April 1', name: 'x' })).status, 400, 'ISO date required');
    assert.equal((await api.del(`${root}/hotels/nope`)).status, 404);
    assert.equal((await api.del(`/api/projects/${other.id}/hotels/${hot.json.id}`)).status, 404);

    // --- version history ---
    const versions = (await api.get(`${root}/versions`)).json as any as J[];
    assert.ok(Array.isArray(versions) && versions.length >= 5);
    assert.ok(versions.every((v) => v.actor === 'user'));
    assert.equal((await api.get(`${root}/versions?actor=agent`)).json.length, 0);
    const byBlock = (await api.get(`${root}/versions?blockId=${b1.json.id}`)).json as any as J[];
    assert.ok(byBlock.length >= 1 && byBlock.length < versions.length);

    const oldest = versions[versions.length - 1];
    const detail = await api.get(`${root}/versions/${oldest.id}`);
    assert.equal(detail.status, 200);
    assert.ok(detail.json.snapshot && detail.json.diff);
    assert.equal((await api.get(`${root}/versions/missing`)).status, 404);

    // checkpoint the latest, then list only checkpoints
    const cp = await api.post(`${root}/checkpoints`, { checkpointName: 'Before cleanup' });
    assert.equal(cp.status, 200);
    assert.equal(cp.json.checkpointName, 'Before cleanup');
    const cps = (await api.get(`${root}/versions?checkpointsOnly=true`)).json as any as J[];
    assert.equal(cps.length, 1);
    assert.equal(cps[0].checkpointName, 'Before cleanup');
    assert.equal((await api.post(`${root}/checkpoints`, { versionId: 'missing' })).status, 404);

    // delete a block, then restore the checkpoint brings it back
    assert.equal((await api.del(`${root}/blocks/${b2.json.id}`)).json.deleted, true);
    const boot = await api.post(`${root}/session`, {});
    const cookie = boot.res.headers.getSetCookie()[0].split(';')[0];
    let snap = (await api.get(`${root}/snapshot`, cookie)).json;
    assert.equal(snap.blocks.some((b: J) => b.id === b2.json.id), false);

    const restored = await api.post(`${root}/versions/${cps[0].id}/restore`, {});
    assert.equal(restored.status, 200);
    snap = (await api.get(`${root}/snapshot`, cookie)).json;
    assert.equal(snap.blocks.some((b: J) => b.id === b2.json.id), true, 'restore re-creates the deleted block');
    const afterRestore = (await api.get(`${root}/versions`)).json as any as J[];
    assert.equal(afterRestore[0].action, 'restore_version', 'restore is non-destructive and recorded');
    assert.equal(snap.currentVersionNum, afterRestore[0].versionNum);
    assert.equal((await api.post(`${root}/versions/missing/restore`, {})).status, 404);

    // undo/redo action labels pass through
    await api.post(`${root}/versions/${cps[0].id}/restore`, { action: 'undo' });
    assert.equal(((await api.get(`${root}/versions`)).json as any as J[])[0].action, 'undo');

    // branch creates an independent project
    const branch = await api.post(`${root}/versions/${cps[0].id}/branch`, { name: 'Alt plan' });
    assert.equal(branch.status, 201);
    assert.notEqual(branch.json.id, pid);
    assert.equal(branch.json.name, 'Alt plan');
    assert.equal((await api.post(`${root}/versions/missing/branch`, {})).status, 404);

    // --- project patch ---
    const upd = await api.patch(root, { name: 'Renamed', description: 'desc' });
    assert.equal(upd.json.name, 'Renamed');
    assert.equal((await api.get(root)).json.description, 'desc');
    assert.equal((await api.patch(root, { dates: 'nope' })).status, 400);

    // --- plan replace ---
    const plan = await api.post(`${root}/plan`, {
      dates: ['2026-05-01'],
      clearExisting: true,
      hotels: [{ slot: 'end', localDate: '2026-05-01', name: 'Plan Hotel' }],
      blocks: [{ startUtc: T0, endUtc: T0 + H, topic: 'Only block' }],
    });
    assert.equal(plan.status, 200);
    assert.equal(plan.json.blocks.length, 1);
    assert.equal(plan.json.hotels.length, 1);
    snap = (await api.get(`${root}/snapshot`, cookie)).json;
    assert.deepEqual(snap.blocks.map((b: J) => b.topic), ['Only block']);
    assert.equal((await api.post(`${root}/plan`, { blocks: 'x' })).status, 400);

    // --- delete project ---
    assert.equal((await api.del(root)).json.deleted, true);
    assert.equal((await api.get(root)).status, 404);
    assert.equal((await api.del(root)).status, 404);
  } finally {
    await srv.stop();
  }
});

test('REST: session state, selection filtering, hotel policy, map snapshot upload + readback', async () => {
  const srv = await startServer();
  try {
    const api = client(srv.base);
    const pid = (await api.post('/api/projects', { name: 'S', homeTimezone: 'Asia/Tokyo' })).json.id as string;
    const root = `/api/projects/${pid}`;

    // everything session scoped needs a cookie
    for (const [m, u] of [['PATCH', '/session/state'], ['POST', '/session/map-snapshot'], ['GET', '/session/map-snapshot']] as const) {
      assert.equal((await api.call(m, `${root}${u}`, m === 'GET' ? undefined : {})).status, 401, `${m} ${u}`);
    }

    const boot = await api.post(`${root}/session`, { tz: 'Asia/Tokyo' });
    const cookie = boot.res.headers.getSetCookie()[0].split(';')[0];
    const blk = (await api.post(`${root}/blocks`, { startUtc: T0, endUtc: T0 + H, topic: 'A', lat: 1, lng: 2 })).json;

    // selection keeps order, drops unknown ids and duplicates
    const st = await api.patch(
      `${root}/session/state`,
      { selectedNodes: [`blk:${blk.id}`, 'blk:ghost', `blk:${blk.id}`], activeBlockId: blk.id, hotelTzPolicy: 'pin-local' },
      cookie
    );
    assert.equal(st.status, 200);
    assert.deepEqual(st.json.selectedNodes, [`blk:${blk.id}`]);
    assert.equal(st.json.hotelTzPolicy, 'pin-local');
    assert.equal(st.json.activeBlockId, blk.id);

    // pinning a different display tz, then going back to the project's own zone un-pins
    let pin = await api.patch(`${root}/session/state`, { displayTimezone: 'Europe/Paris' }, cookie);
    assert.equal(pin.json.displayTimezone, 'Europe/Paris');
    assert.equal(pin.json.displayTimezonePinned, true);
    pin = await api.patch(`${root}/session/state`, { displayTimezone: 'Asia/Tokyo' }, cookie);
    assert.equal(pin.json.displayTimezonePinned, false);

    // map snapshot: empty first, then stored, sanitised, and image optional on readback
    assert.equal((await api.get(`${root}/session/map-snapshot`, cookie)).json.snapshot, null);
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const up = await api.post(
      `${root}/session/map-snapshot`,
      {
        width: 400,
        height: 300,
        zoom: 12,
        center: { lat: 35.6, lng: 139.7 },
        bounds: { north: 36, south: 35, east: 140, west: 139 },
        imageBase64: `data:image/png;base64,${png}`,
        drawings: [{ id: 's1', color: '#ff0000', points: [[35.6, 139.7], [35.7, 139.8]] }, { id: 's2', color: 'red;evil', points: [[1, 2], [3, 4]] }],
      },
      cookie
    );
    assert.equal(up.status, 200);
    assert.equal(up.json.drawingCount, 2);
    const full = (await api.get(`${root}/session/map-snapshot`, cookie)).json.snapshot;
    assert.equal(full.imageBase64, png);
    assert.notEqual(full.drawings[1].color, 'red;evil');
    const meta = (await api.get(`${root}/session/map-snapshot?includeImage=0`, cookie)).json.snapshot;
    assert.equal(meta.imageBase64, undefined);
    assert.equal(meta.zoom, 12);
    assert.equal((await api.post(`${root}/session/map-snapshot`, { width: 'x' }, cookie)).status, 400);
  } finally {
    await srv.stop();
  }
});

test('Auth: cookie flags, Secure behind proxy, cross-project replay, tampering, expired session', async () => {
  const srv = await startServer({ SESSION_SECRET: 'a-test-secret-that-is-long-enough' });
  try {
    const api = client(srv.base);
    const a = (await api.post('/api/projects', { name: 'A' })).json.id as string;
    const b = (await api.post('/api/projects', { name: 'B' })).json.id as string;

    const plain = await api.post(`/api/projects/${a}/session`, {});
    assert.doesNotMatch(plain.res.headers.getSetCookie()[0], /Secure/i);
    assert.match(plain.res.headers.getSetCookie()[0], /Max-Age=\d+/);

    const proxied = await fetch(`${srv.base}/api/projects/${a}/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
      body: '{}',
    });
    assert.match(proxied.headers.getSetCookie()[0], /Secure/i);

    const pair = plain.res.headers.getSetCookie()[0].split(';')[0];
    const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
    assert.equal(name, `tc_s_${a}`);
    assert.equal((await api.get(`/api/projects/${a}/snapshot`, pair)).status, 200);

    // replay A's cookie value under B's cookie name: HMAC is bound to the project
    assert.equal((await api.get(`/api/projects/${b}/snapshot`, `tc_s_${b}=${value}`)).status, 401);
    // tamper: flip a char in the signature, truncate, drop the dot, empty
    const flipped = value.slice(0, -1) + (value.endsWith('A') ? 'B' : 'A');
    for (const bad of [flipped, value.slice(0, -5), value.replace('.', ''), '', '.', `.${value.split('.')[1]}`]) {
      assert.equal((await api.get(`/api/projects/${a}/snapshot`, `${name}=${bad}`)).status, 401, `bad token: ${bad}`);
    }
    // a good cookie among junk cookies still works; first occurrence wins
    assert.equal((await api.get(`/api/projects/${a}/snapshot`, `foo=bar; ${pair}; baz=qux`)).status, 200);
    assert.equal((await api.get(`/api/projects/${a}/snapshot`, `${name}=junk; ${pair}`)).status, 401);
  } finally {
    await srv.stop();
  }
});

test('Auth: a session past its expiry is rejected even with a valid signature', async () => {
  const srv = await startServer({ SESSION_SECRET: 'a-test-secret-that-is-long-enough' });
  try {
    const api = client(srv.base);
    const pid = (await api.post('/api/projects', { name: 'E' })).json.id as string;
    const boot = await api.post(`/api/projects/${pid}/session`, {});
    const pair = boot.res.headers.getSetCookie()[0].split(';')[0];
    assert.equal((await api.get(`/api/projects/${pid}/snapshot`, pair)).status, 200);

    const pool = new pg.Pool({ connectionString: srv.databaseUrl, max: 1 });
    await pool.query('UPDATE sessions SET expires_at = $1', [Date.now() - 60_000]);
    await pool.end();

    assert.equal((await api.get(`/api/projects/${pid}/snapshot`, pair)).status, 401);
  } finally {
    await srv.stop();
  }
});

test('SSE: init snapshot, per-project broadcast on REST and MCP writes, project_deleted, isolation', async () => {
  const srv = await startServer();
  try {
    const api = client(srv.base);
    const mk = async (name: string) => {
      const pid = (await api.post('/api/projects', { name, homeTimezone: 'Asia/Tokyo' })).json.id as string;
      const boot = await api.post(`/api/projects/${pid}/session`, {});
      return { pid, cookie: boot.res.headers.getSetCookie()[0].split(';')[0] };
    };
    const A = await mk('A');
    const B = await mk('B');

    const open = async (x: { pid: string; cookie: string }) => {
      const ctrl = new AbortController();
      const res = await fetch(`${srv.base}/api/projects/${x.pid}/events`, { headers: { Cookie: x.cookie }, signal: ctrl.signal });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
      const events: J[] = [];
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const chunk = buf.slice(0, i);
              buf = buf.slice(i + 2);
              if (chunk.startsWith('data: ')) events.push(JSON.parse(chunk.slice(6)));
            }
          }
        } catch {
          // aborted
        }
      })();
      const waitFor = async (pred: (e: J) => boolean, ms = 3000) => {
        const t = Date.now();
        while (Date.now() - t < ms) {
          const hit = events.find(pred);
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`timed out waiting for event; got ${JSON.stringify(events.map((e) => e.reason ?? e.type))}`);
      };
      return { events, waitFor, close: () => ctrl.abort() };
    };

    const sa = await open(A);
    const sb = await open(B);
    const init = await sa.waitFor((e) => e.reason === 'init');
    assert.equal(init.type, 'snapshot');
    assert.equal(init.payload.project.id, A.pid);
    await sb.waitFor((e) => e.reason === 'init');
    assert.equal((await (await fetch(`${srv.base}/api/health`)).json() as J).sse.totalClients, 2);

    // REST write -> only A's stream
    await api.post(`/api/projects/${A.pid}/blocks`, { startUtc: T0, endUtc: T0 + H, topic: 'Via REST' });
    const upd = await sa.waitFor((e) => e.reason === 'ui:create_block');
    assert.equal(upd.payload.blocks[0].topic, 'Via REST');

    // MCP write over HTTP -> A's stream, live, no reload
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const mcp = new Client({ name: 'sse-test', version: '1' });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp?project=${A.pid}`)));
    const baseVersion = (await fetch(`${srv.base}/api/projects/${A.pid}`)).headers.get('x-project-version')!;
    await mcp.callTool({ name: 'create_block', arguments: { date: '2026-04-01', startTime: '13:00', endTime: '14:00', topic: 'Via MCP', baseVersion } });
    const mcpEvt = await sa.waitFor((e) => e.reason === 'mcp:create_block');
    assert.ok(mcpEvt.payload.blocks.some((b: J) => b.topic === 'Via MCP' && b.updatedBy === 'agent'));
    await mcp.close();

    assert.equal(sb.events.filter((e) => e.reason !== 'init').length, 0, 'project B saw nothing from project A');

    // session-only update goes to the owning session only
    await api.patch(`/api/projects/${B.pid}/session/state`, { hotelTzPolicy: 'pin-local' }, B.cookie);
    const ui = await sb.waitFor((e) => e.reason === 'ui:state');
    assert.equal(ui.payload.session.hotelTzPolicy, 'pin-local');

    // delete tells everyone on the project
    await api.del(`/api/projects/${A.pid}`);
    await sa.waitFor((e) => e.type === 'project_deleted');
    for (let i = 0; i < 40; i++) {
      if (((await (await fetch(`${srv.base}/api/health`)).json()) as J).sse.totalClients === 1) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(((await (await fetch(`${srv.base}/api/health`)).json()) as J).sse.totalClients, 1);

    // client disconnect is cleaned up
    sb.close();
    for (let i = 0; i < 40; i++) {
      if (((await (await fetch(`${srv.base}/api/health`)).json()) as J).sse.totalClients === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(((await (await fetch(`${srv.base}/api/health`)).json()) as J).sse.totalClients, 0);
    sa.close();
  } finally {
    await srv.stop();
  }
});

test('Geocode & OSRM proxies: success, caching, validation, upstream failure (stubbed upstream)', async () => {
  let mode: 'ok' | 'fail' = 'ok';
  const stub = await startStub((req, res) => {
    if (mode === 'fail') {
      res.statusCode = 500;
      res.end('boom');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.startsWith('/search')) {
      res.end(JSON.stringify([{ display_name: 'Tokyo Tower, Minato', lat: '35.6586', lon: '139.7454' }]));
    } else if (req.url?.startsWith('/route/v1/foot/')) {
      res.end(JSON.stringify({ routes: [{ distance: 1234, duration: 900, geometry: { coordinates: [[139.7, 35.6], [139.8, 35.7]] } }] }));
    } else if (req.url?.startsWith('/route/v1/')) {
      res.end(JSON.stringify({ routes: [] }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  const srv = await startServer({ NOMINATIM_URL: `${stub.url}/search`, OSRM_URL: stub.url });
  try {
    const api = client(srv.base);

    assert.deepEqual((await api.get('/api/geocode')).json, []);
    assert.deepEqual((await api.get('/api/geocode?q=%20%20')).json, []);
    const g = await api.get('/api/geocode?q=Tokyo%20Tower');
    assert.deepEqual(g.json, [{ displayName: 'Tokyo Tower, Minato', lat: 35.6586, lng: 139.7454 }]);
    assert.match(stub.hits[0], /q=Tokyo\+Tower/);
    assert.match(stub.hits[0], /format=json/);
    await api.get('/api/geocode?q=tokyo%20tower'); // case-insensitive cache
    assert.equal(stub.hits.filter((h) => h.startsWith('/search')).length, 1, 'second lookup served from cache');

    mode = 'fail';
    const gf = await api.get('/api/geocode?q=Somewhere%20else');
    assert.equal(gf.status, 502);
    assert.match(gf.json.error, /500/);
    mode = 'ok';

    const pts = [{ lat: 35.6, lng: 139.7 }, { lat: 35.7, lng: 139.8 }];
    const r = await api.post('/api/osrm-route', { points: pts, mode: 'walking' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { distanceMeters: 1234, durationSeconds: 900, geometry: [[35.6, 139.7], [35.7, 139.8]], mode: 'walking' });
    assert.ok(stub.hits.some((h) => h.startsWith('/route/v1/foot/139.7,35.6;139.8,35.7')));

    assert.equal((await api.post('/api/osrm-route', { points: pts, mode: 'driving' })).status, 404, 'upstream with no routes');
    assert.equal((await api.post('/api/osrm-route', { points: [pts[0]] })).status, 400);
    assert.equal((await api.post('/api/osrm-route', { points: [pts[0], { lat: 99, lng: 0 }, { lat: 'x', lng: 1 }] })).status, 400, 'invalid points are filtered out');
    assert.equal((await api.post('/api/osrm-route', { points: Array.from({ length: 51 }, () => pts[0]) })).status, 400);
    assert.equal((await api.post('/api/osrm-route', {})).status, 400);
    // unknown mode falls back to driving
    const fallbackHits = stub.hits.length;
    await api.post('/api/osrm-route', { points: pts, mode: 'teleport' });
    assert.match(stub.hits[fallbackHits], /^\/route\/v1\/driving\//);

    mode = 'fail';
    // pins current behaviour: an upstream failure is reported as "no route" (404), unlike geocode's 502
    assert.equal((await api.post('/api/osrm-route', { points: pts, mode: 'walking' })).status, 404);
  } finally {
    await srv.stop();
    await stub.close();
  }
});

test('Server basics: health, invalid ids, MCP endpoint guards', async () => {
  const srv = await startServer();
  try {
    const api = client(srv.base);
    const h = (await api.get('/api/health')).json;
    assert.equal(h.ok, true);
    assert.equal(h.sse.totalClients, 0);

    assert.equal((await api.get('/mcp')).status, 405);
    assert.equal((await api.del('/mcp')).status, 200);
    const badSess = await api.post('/mcp?session=bad%20id', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(badSess.status, 400);
    assert.equal(badSess.json.error.code, -32602);
    assert.equal((await api.post('/mcp?project=' + 'x'.repeat(65), {})).status, 400);
    assert.equal((await api.post('/api/projects', { name: 'ok' })).status, 201);
    assert.equal((await api.post('/api/legacy/sessions/unknown/claim', {})).status, 404);
  } finally {
    await srv.stop();
  }
});
