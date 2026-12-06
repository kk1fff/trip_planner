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
      id, projectId: 'p1', kind: 'activity', topic, location: '', address: '', lat: null, lng: null, category: 'activity',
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

