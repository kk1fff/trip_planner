import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildPhoneDays } from '../shared/phoneModel.js';
import { zonedLocalToUtcMs as zl } from '../shared/timezone.js';
import type { DayHotel, Project, TripBlock } from '../shared/types.js';
import { normalizePresence, type Presence } from './domain/presence.js';
import { composeNow, composeUserView } from './domain/userContext.js';
import { composeUserLocation } from './domain/userLocation.js';
import { computeNowPosition } from '../shared/tripNow.js';
import { createTripPlannerMcpServer } from './mcp.js';
import { openTestDb, startServer } from './testutil.js';

const zonedLocalToUtcMs = (d: string, hhmm: string, tz: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return zl(d, h * 60 + m, tz);
};
const NOW = Date.UTC(2026, 3, 1, 3, 30); // 12:30 in Tokyo on 2026-04-01

function presence(over: Partial<Presence> = {}): Presence {
  return {
    device: 'phone',
    surface: 'list',
    level: 0,
    dayIndex: 0,
    firstVisible: null,
    lastVisible: null,
    map: null,
    clientTime: NOW,
    timezone: 'America/Los_Angeles',
    location: null,
    locationAt: null,
    locationState: 'off',
    online: true,
    ...over,
  };
}

test('normalizePresence: drops unknown keys, rejects bad numbers, ignores coordinates unless granted', () => {
  const valid = new Set(['blk:a', 'blk:b']);
  const p = normalizePresence(
    { surface: 'map', level: 2, dayIndex: 1, firstVisible: 'blk:a', lastVisible: 'blk:zzz', timezone: 'Asia/Tokyo',
      map: { center: { lat: 35, lng: 139 }, zoom: 14, bounds: { north: 36, south: 34, east: 140, west: 138 } },
      location: { lat: 35, lng: 139, accuracyM: 12.4 }, locationAt: NOW + 99999, locationState: 'off' },
    valid, NOW
  );
  assert.equal(p.firstVisible, 'blk:a');
  assert.equal(p.lastVisible, null, 'a key that is not in the project is dropped');
  assert.equal(p.location, null, 'no coordinates without granted');
  assert.equal(p.map?.zoom, 14);

  const g = normalizePresence({ surface: 'list', locationState: 'granted', location: { lat: 35, lng: 139, accuracyM: 12.4 }, locationAt: NOW + 99999 }, valid, NOW);
  assert.deepEqual(g.location, { lat: 35, lng: 139, accuracyM: 12 });
  assert.equal(g.locationAt, NOW, 'a fix time in the future is clamped');

  assert.throws(() => normalizePresence({ surface: 'nope' }, valid, NOW));
  assert.throws(() => normalizePresence({ surface: 'list', level: 9 }, valid, NOW));
  assert.throws(() => normalizePresence({ surface: 'map', map: { center: { lat: 99, lng: 0 }, zoom: 3 } }, valid, NOW));
  assert.equal(normalizePresence({ surface: 'list', timezone: 'Not/AZone' }, valid, NOW).timezone, 'UTC');
});

function fixture() {
  const project = {
    id: 'p1', name: 'T', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01', '2026-04-02'],
  } as unknown as Project;
  const mk = (id: string, topic: string, from: string, to: string, date = '2026-04-01'): TripBlock =>
    ({
      id, projectId: 'p1', kind: 'activity', topic, location: '', address: '', lat: 35.7, lng: 139.7, category: 'activity',
      travelMode: 'transit', durationText: '', costEstimate: '', notes: '', places: [], updatedBy: 'user',
      startUtc: zonedLocalToUtcMs(date, from, 'Asia/Tokyo'), endUtc: zonedLocalToUtcMs(date, to, 'Asia/Tokyo'),
    }) as unknown as TripBlock;
  const blocks = [mk('a', 'Breakfast', '08:00', '09:00'), mk('b', 'Museum', '12:00', '13:00'), mk('c', 'Dinner', '18:00', '19:30')];
  const days = buildPhoneDays(project, blocks, [] as DayHotel[]);
  return { project, blocks, days };
}

test('composeNow: in progress, between, outside; phone time shown next to trip time', () => {
  const { project, days } = fixture();
  const stored = (p: Presence) => ({ presence: p, receivedAt: NOW });

  const inBlock = composeNow(project, days, NOW, stored(presence()));
  assert.equal(inBlock.state, 'in');
  assert.equal(inBlock.current?.title, 'Museum');
  assert.equal(inBlock.tripTime, '12:30');
  assert.equal(inBlock.phoneTime, '20:30');
  assert.equal(inBlock.phoneTimezone, 'America/Los_Angeles');

  const gapMs = zonedLocalToUtcMs('2026-04-01', '15:00', 'Asia/Tokyo');
  const gap = composeNow(project, days, gapMs, null);
  assert.equal(gap.state, 'between');
  assert.equal(gap.previous?.title, 'Museum');
  assert.equal(gap.next?.title, 'Dinner');
  assert.equal((gap.next as any).inMinutes, 180);
  assert.equal(gap.phoneTime, undefined, 'no phone time until the phone reports');

  const outside = composeNow(project, days, zonedLocalToUtcMs('2026-05-01', '10:00', 'Asia/Tokyo'), null);
  assert.equal(outside.state, 'outside');
  assert.equal((outside as any).relation, 'after');
});

test('composeUserView: staleness by age, background and offline', () => {
  const { days } = fixture();
  const at = (p: Presence, age: number) => composeUserView({ presence: p, receivedAt: NOW - age * 1000 }, days, NOW)!;
  assert.equal(at(presence({ firstVisible: 'blk:b' }), 5).stale, false);
  assert.equal(at(presence({ firstVisible: 'blk:b' }), 5).firstVisible?.title, 'Museum');
  assert.equal(at(presence(), 600).stale, true);
  assert.equal(at(presence({ surface: 'background' }), 1).stale, true);
  assert.equal(at(presence({ online: false }), 1).stale, true);
  assert.equal(at(presence({ surface: 'list', map: { center: { lat: 1, lng: 1 }, zoom: 3, bounds: null } }), 1).map, null, 'map only while map is open');
  assert.equal(composeUserView(null, days, NOW), null);
});

test('MCP: phone sessions get userView/now/guidance and a reminder on writes; others do not', async () => {
  const db = await openTestDb();
  try {
    const project = await db.createProject({ name: 'Tokyo', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01'] });
    const blk = await db.createBlock({ projectId: project.id, topic: 'Museum', startUtc: NOW - 1800_000, endUtc: NOW + 1800_000 });
    const sess = await db.createSession(project.id);
    const connect = async (scope: { sessionId?: string; projectId?: string }) => {
      const server = createTripPlannerMcpServer(scope, { store: db.store, hub: db.hub });
      const client = new Client({ name: 't', version: '1' });
      const [c, s] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(s), client.connect(c)]);
      const call = async (name: string, args: Record<string, unknown> = {}) =>
        JSON.parse(((await client.callTool({ name, arguments: args })) as any).content[0].text);
      return { call, close: () => Promise.all([client.close(), server.close()]) };
    };

    const s = await connect({ sessionId: sess.sessionId });
    const before = await s.call('get_active_context');
    assert.equal(before.userView, null, 'no presence yet, no userView');
    assert.ok(before.now, 'now is available to every session');
    assert.equal(before.reminder, undefined);

    await db.store.setSessionPresence(sess.sessionId, presence({ firstVisible: `blk:${blk.id}`, surface: 'list' }));
    const after = await s.call('get_active_context');
    assert.match(after.guidance, /on a phone/);
    assert.equal(after.userView.firstVisible.title, 'Museum');
    assert.equal(after.userView.stale, false);
    assert.equal(after.now.tripTimezone, 'Asia/Tokyo');
    assert.ok(after.now.state === 'in' || after.now.state === 'outside');
    assert.match(after.reminder, /phone/i);

    const write = await s.call('create_block', {
      baseVersion: after.projectVersion, topic: 'Lunch', date: '2026-04-01', startTime: '12:00', endTime: '13:00',
    });
    assert.ok(!write.error, write.error);
    assert.match(write.reminder, /confirm/i, 'writes carry the advisory');

    const m = await connect({ projectId: project.id });
    const plain = await m.call('get_active_context');
    assert.equal(plain.guidance, undefined);
    assert.equal(plain.reminder, undefined, 'project mode has no phone advisory');

    // gone session: the clearer error
    await db.store.deleteSession(sess.sessionId);
    const gone = await s.call('get_active_context');
    assert.match(gone.error, /copy the current session id again/);
  } finally {
    await db.close();
  }
});

test('HTTP: presence needs a session, validates, rate limits, and a state PATCH does not clobber it', async () => {
  const srv = await startServer();
  try {
    const j = { 'Content-Type': 'application/json' };
    const p = (await (await fetch(`${srv.base}/api/projects`, { method: 'POST', headers: j, body: '{"name":"P"}' })).json()) as any;
    const url = `${srv.base}/api/projects/${p.id}/session/presence`;
    const put = (body: unknown, cookie?: string) =>
      fetch(url, { method: 'PUT', headers: { ...j, ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });

    assert.equal((await put({ surface: 'list' })).status, 401);
    const boot = await fetch(`${srv.base}/api/projects/${p.id}/session`, { method: 'POST', headers: j, body: '{}' });
    const cookie = boot.headers.getSetCookie()[0].split(';')[0];
    const sessionId = ((await boot.json()) as any).session.sessionId as string;

    assert.equal((await put({ surface: 'bogus' }, cookie)).status, 400);
    assert.equal((await put({ surface: 'list', level: 1, timezone: 'Asia/Tokyo' }, cookie)).status, 200);
    assert.equal((await put({ surface: 'list' }, cookie)).status, 429, 'one write per second');
    assert.equal((await put({ surface: 'list', pad: 'x'.repeat(3000) }, cookie)).status, 413);

    const raw = new pg.Pool({ connectionString: srv.databaseUrl, max: 1 });
    const stored = async () =>
      (await raw.query('SELECT data->\'presence\' AS p FROM sessions WHERE session_id = $1', [sessionId])).rows[0].p;
    assert.equal((await stored()).level, 1);
    assert.equal((await stored()).timezone, 'Asia/Tokyo');

    const patch = await fetch(`${srv.base}/api/projects/${p.id}/session/state`, {
      method: 'PATCH', headers: { ...j, Cookie: cookie }, body: JSON.stringify({ selectedNodes: [] }),
    });
    assert.equal(patch.status, 200);
    assert.equal((await stored()).level, 1, 'state patch keeps presence');
    await raw.end();
  } finally {
    await srv.stop();
  }
});


test('composeUserLocation: gps first, then the map the user is looking at, then the schedule; stale fixes fall through', () => {
  const { project, days } = fixture();
  const pos = (ms: number) => computeNowPosition(days, ms, project.homeTimezone);
  const stored = (p: Presence, age = 0) => ({ presence: p, receivedAt: NOW - age * 1000 });
  const gps = { lat: 35.01, lng: 139.01, accuracyM: 20 };

  const fresh = composeUserLocation(stored(presence({ location: gps, locationAt: NOW - 30_000, locationState: 'granted' })), days, pos(NOW), NOW)!;
  assert.equal(fresh.source, 'gps');
  assert.equal(fresh.accuracyM, 20);
  assert.equal(fresh.ageSeconds, 30);

  const mapP = { map: { center: { lat: 35.5, lng: 139.5 }, zoom: 14, bounds: null }, surface: 'map' as const };
  const oldFix = presence({ ...mapP, location: gps, locationAt: NOW - 11 * 60_000, locationState: 'granted' });
  assert.equal(composeUserLocation(stored(oldFix), days, pos(NOW), NOW)!.source, 'map', 'a fix older than 10 min is not trusted');
  assert.equal(composeUserLocation(stored(presence({ ...mapP, location: gps, locationAt: NOW, locationState: 'denied' })), days, pos(NOW), NOW)!.source, 'map', 'coordinates need granted');
  assert.equal(composeUserLocation(stored(presence({ ...mapP, surface: 'list' })), days, pos(NOW), NOW)!.source, 'schedule', 'a closed map says nothing');
  assert.equal(composeUserLocation(stored(presence({ ...mapP }), 600), days, pos(NOW), NOW)!.source, 'schedule', 'an old map view is ignored');

  // clock skew: a phone 1 h behind the server still has a fresh fix
  const skewed = presence({ clientTime: NOW - 3600_000, location: gps, locationAt: NOW - 3600_000 - 20_000, locationState: 'granted' });
  const sk = composeUserLocation(stored(skewed), days, pos(NOW), NOW)!;
  assert.equal(sk.source, 'gps');
  assert.equal(sk.ageSeconds, 20);

  const sched = composeUserLocation(null, days, pos(NOW), NOW);
  assert.equal(sched?.source, 'schedule');
  assert.equal(composeUserLocation(null, days, pos(zonedLocalToUtcMs('2026-05-01', '10:00', 'Asia/Tokyo')), NOW), null, 'outside the trip and no other source');
});

test('MCP: userLocation from a shared fix; lastAgentSeenAt is throttled and never extends the session', async () => {
  const db = await openTestDb();
  try {
    const project = await db.createProject({ name: 'Tokyo', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01'] });
    await db.createBlock({ projectId: project.id, topic: 'Senso-ji', startUtc: NOW + 3600_000, endUtc: NOW + 7200_000, lat: 35.7148, lng: 139.7967 });
    const sess = await db.createSession(project.id);
    assert.equal(sess.lastAgentSeenAt, null);
    const expiresBefore = (await db.getSession(sess.sessionId))!.expiresAt;

    const server = createTripPlannerMcpServer({ sessionId: sess.sessionId }, { store: db.store, hub: db.hub });
    const client = new Client({ name: 't', version: '1' });
    const [c, sv] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(sv), client.connect(c)]);
    const ctx = async () => JSON.parse(((await client.callTool({ name: 'get_active_context', arguments: {} })) as any).content[0].text);

    await db.store.setSessionPresence(sess.sessionId, presence({ location: { lat: 35.7149, lng: 139.7968, accuracyM: 15 }, locationAt: Date.now() - 5000, locationState: 'granted', clientTime: Date.now() }));
    const r = await ctx();
    assert.equal(r.userLocation.source, 'gps');
    assert.equal(r.userLocation.nearest.title, 'Senso-ji');
    assert.ok(r.userLocation.nearest.distanceM < 50);

    const seen = (await db.getSession(sess.sessionId))!;
    assert.ok(seen.lastAgentSeenAt, 'the agent was recorded');
    assert.equal(seen.expiresAt, expiresBefore, 'an agent never extends the session');
    await ctx();
    assert.equal((await db.getSession(sess.sessionId))!.lastAgentSeenAt, seen.lastAgentSeenAt, 'throttled to one write per 10 s');
    assert.equal(await db.store.markAgentSeen(sess.sessionId), false);
    await db.sql(`UPDATE sessions SET data = jsonb_set(data, '{lastAgentSeenAt}', to_jsonb($2::text)) WHERE session_id = $1`, [sess.sessionId, new Date(Date.now() - 30_000).toISOString()]);
    assert.equal(await db.store.markAgentSeen(sess.sessionId), true, 'writes again after the throttle window');
    await client.close();
    await server.close();
  } finally {
    await db.close();
  }
});

test('HTTP: reset mints a new id and kills the old one; coordinates never appear in the browser snapshot', async () => {
  const srv = await startServer();
  try {
    const j = { 'Content-Type': 'application/json' };
    const p = (await (await fetch(`${srv.base}/api/projects`, { method: 'POST', headers: j, body: '{"name":"P"}' })).json()) as any;
    const api = `${srv.base}/api/projects/${p.id}`;
    const boot = await fetch(`${api}/session`, { method: 'POST', headers: j, body: '{}' });
    const cookie1 = boot.headers.getSetCookie()[0].split(';')[0];
    const id1 = ((await boot.json()) as any).session.sessionId as string;

    const put = await fetch(`${api}/session/presence`, {
      method: 'PUT', headers: { ...j, Cookie: cookie1 },
      body: JSON.stringify({ surface: 'list', locationState: 'granted', location: { lat: 12.3456, lng: 65.4321, accuracyM: 9 } }),
    });
    assert.equal(put.status, 200);
    // an 'off' report clears the coordinates in the database
    const raw = new pg.Pool({ connectionString: srv.databaseUrl, max: 1 });
    const stored = async () => (await raw.query("SELECT data->'presence' AS p FROM sessions WHERE session_id = $1", [id1])).rows[0].p;
    assert.equal((await stored()).location.lat, 12.3456);
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal((await fetch(`${api}/session/presence`, { method: 'PUT', headers: { ...j, Cookie: cookie1 }, body: JSON.stringify({ surface: 'list', locationState: 'off' }) })).status, 200);
    assert.equal((await stored()).location, null);
    assert.equal((await stored()).locationAt, null);
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal((await fetch(`${api}/session/presence`, { method: 'PUT', headers: { ...j, Cookie: cookie1 }, body: JSON.stringify({ surface: 'list', locationState: 'granted', location: { lat: 12.3456, lng: 65.4321, accuracyM: 9 } }) })).status, 200);
    await raw.end();
    for (const path of ['/snapshot', '']) {
      const body = await (await fetch(`${api}${path}`, { headers: { Cookie: cookie1 } })).text();
      assert.ok(!body.includes('12.3456') && !body.includes('65.4321'), `no coordinates in GET ${path || '/'}`);
    }

    assert.equal((await fetch(`${api}/session/reset`, { method: 'POST', headers: j, body: '{}' })).status, 401, 'needs a session');
    const reset = await fetch(`${api}/session/reset`, { method: 'POST', headers: { ...j, Cookie: cookie1 }, body: '{}' });
    assert.equal(reset.status, 200);
    const cookie2 = reset.headers.getSetCookie()[0].split(';')[0];
    const id2 = ((await reset.json()) as any).session.sessionId as string;
    assert.notEqual(id2, id1);
    assert.equal((await fetch(`${api}/snapshot`, { headers: { Cookie: cookie1 } })).status, 401, 'the old browser session is gone');
    assert.equal((await fetch(`${api}/snapshot`, { headers: { Cookie: cookie2 } })).status, 200);
  } finally {
    await srv.stop();
  }
});

test('composeUserLocation: during a transition the schedule falls back to the stop being left', () => {
  const { project, days } = fixture();
  const tr = { id: 't', projectId: 'p1', kind: 'transition', topic: 'Walk', location: '', address: '', lat: null, lng: null, category: 'activity', travelMode: 'walking', durationText: '', costEstimate: '', notes: '', places: [], updatedBy: 'user',
    startUtc: zonedLocalToUtcMs('2026-04-01', '09:00', 'Asia/Tokyo'), endUtc: zonedLocalToUtcMs('2026-04-01', '12:00', 'Asia/Tokyo') } as unknown as TripBlock;
  const base = fixture();
  const withTr = buildPhoneDays(project, [...base.blocks, tr], [] as DayHotel[]);
  const at = zonedLocalToUtcMs('2026-04-01', '10:30', 'Asia/Tokyo');
  const loc = composeUserLocation(null, withTr, computeNowPosition(withTr, at, project.homeTimezone), at);
  assert.equal(loc?.source, 'schedule');
  assert.ok(loc && Math.abs(loc.lat - 35.7) < 1e-9);
  assert.match(loc!.note, /travelling/);
  void days;
});

test('MCP point_at: set, replace, clear, validate, expire; user dismissal over HTTP; project mode refused', async () => {
  const db = await openTestDb();
  try {
    const project = await db.createProject({ name: 'Tokyo', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01'] });
    const a = await db.createBlock({ projectId: project.id, topic: 'A', startUtc: NOW, endUtc: NOW + 3600_000 });
    const b = await db.createBlock({ projectId: project.id, topic: 'B', startUtc: NOW + 7200_000, endUtc: NOW + 9000_000 });
    const sess = await db.createSession(project.id);
    const connect = async (scope: { sessionId?: string; projectId?: string }) => {
      const server = createTripPlannerMcpServer(scope, { store: db.store, hub: db.hub });
      const client = new Client({ name: 't', version: '1' });
      const [c, s] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(s), client.connect(c)]);
      return {
        call: async (name: string, args: Record<string, unknown> = {}) => {
          const t: string = ((await client.callTool({ name, arguments: args })) as any).content[0].text;
          try {
            return JSON.parse(t);
          } catch {
            return { error: t }; // schema-validation failures are plain-text MCP errors
          }
        },
      };
    };
    const s = await connect({ sessionId: sess.sessionId });
    const focus = async () => (await db.getSession(sess.sessionId))!.agentFocus;

    assert.equal(await focus(), null);
    const r = await s.call('point_at', { nodeKeys: [`blk:${a.id}`], message: 'This one' });
    assert.deepEqual(r.highlighted, [`blk:${a.id}`]);
    assert.deepEqual((await focus())!.nodeKeys, [`blk:${a.id}`]);
    assert.equal((await focus())!.message, 'This one');
    assert.deepEqual((await s.call('get_active_context')).agentFocus.nodeKeys, [`blk:${a.id}`]);

    await s.call('point_at', { nodeKeys: [`blk:${b.id}`, `blk:${b.id}`] });
    assert.deepEqual((await focus())!.nodeKeys, [`blk:${b.id}`], 'replaces, de-duplicates');

    assert.match((await s.call('point_at', { nodeKeys: ['blk:nope'] })).error, /Unknown nodeKey/);
    assert.match((await s.call('point_at', {})).error, /at least one/);
    assert.match((await s.call('point_at', { nodeKeys: ['  '] })).error, /at least one/, 'whitespace-only keys do not count');
    const otherProj = await db.createProject({ name: 'Other', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01'] });
    const foreign = await db.createBlock({ projectId: otherProj.id, topic: 'Foreign', startUtc: NOW, endUtc: NOW + 1000 });
    assert.match((await s.call('point_at', { nodeKeys: [`blk:${foreign.id}`] })).error, /Unknown nodeKey/, 'another project\'s block is refused');
    assert.ok((await s.call('point_at', { nodeKeys: [`blk:${b.id}`], message: 'x'.repeat(201) })).error, 'message over 200 characters is refused');
    assert.ok((await s.call('point_at', { nodeKeys: Array.from({ length: 11 }, (_, i) => `blk:${i}`) })).error, 'more than 10 keys is refused');
    assert.deepEqual((await focus())!.nodeKeys, [`blk:${b.id}`], 'a rejected call leaves the highlight alone');

    assert.equal((await s.call('point_at', { clear: true })).cleared, true);
    assert.equal(await focus(), null);

    await s.call('point_at', { nodeKeys: [`blk:${a.id}`] });
    await db.sql(`UPDATE sessions SET data = jsonb_set(data, '{agentFocus,expiresAt}', to_jsonb($2::bigint)) WHERE session_id = $1`, [sess.sessionId, Date.now() - 1000]);
    assert.equal(await focus(), null, 'expired highlights are not shown');

    const m = await connect({ projectId: project.id });
    assert.match((await m.call('point_at', { nodeKeys: [`blk:${a.id}`] })).error, /needs a session/);

    // it is not project content: no new version
    const v = await db.currentVersion(project.id);
    await s.call('point_at', { nodeKeys: [`blk:${a.id}`] });
    assert.equal(await db.currentVersion(project.id), v);
  } finally {
    await db.close();
  }
});

test('HTTP: the user dismisses the highlight; other sessions are unaffected', async () => {
  const srv = await startServer();
  try {
    const j = { 'Content-Type': 'application/json' };
    const p = (await (await fetch(`${srv.base}/api/projects`, { method: 'POST', headers: j, body: '{"name":"P"}' })).json()) as any;
    const api = `${srv.base}/api/projects/${p.id}`;
    const boot = await fetch(`${api}/session`, { method: 'POST', headers: j, body: '{}' });
    const cookie = boot.headers.getSetCookie()[0].split(';')[0];
    assert.equal((await fetch(`${api}/session/focus`, { method: 'DELETE' })).status, 401);
    // a second browser session on the same project keeps its own highlight
    const boot2 = await fetch(`${api}/session`, { method: 'POST', headers: j, body: '{}' });
    const cookie2 = boot2.headers.getSetCookie()[0].split(';')[0];
    const id1 = ((await (await fetch(`${api}/snapshot`, { headers: { Cookie: cookie } })).json()) as any).session.sessionId as string;
    const id2 = ((await (await fetch(`${api}/snapshot`, { headers: { Cookie: cookie2 } })).json()) as any).session.sessionId as string;
    assert.notEqual(id1, id2);
    const raw = new pg.Pool({ connectionString: srv.databaseUrl, max: 1 });
    const setFocus = (id: string) => raw.query(`UPDATE sessions SET data = jsonb_set(data, '{agentFocus}', $2::jsonb) WHERE session_id = $1`, [id, JSON.stringify({ nodeKeys: [], message: 'm', setAt: new Date().toISOString(), expiresAt: Date.now() + 3600_000 })]);
    await setFocus(id1);
    await setFocus(id2);
    const focusOf = async (c: string) => ((await (await fetch(`${api}/snapshot`, { headers: { Cookie: c } })).json()) as any).session.agentFocus;
    assert.equal((await fetch(`${api}/session/focus`, { method: 'DELETE', headers: { Cookie: cookie } })).status, 200);
    assert.equal(await focusOf(cookie), null);
    assert.equal((await focusOf(cookie2)).message, 'm', 'the other session is unaffected');
    await raw.end();
  } finally {
    await srv.stop();
  }
});
