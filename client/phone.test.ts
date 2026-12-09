import test from 'node:test';
import assert from 'node:assert/strict';
import { zonedLocalToUtcMs } from '../shared/timezone.js';
import type { DayHotel, Project, TripBlock } from '../shared/types.js';
import { buildPhoneDays } from '../shared/phoneModel.js';
import { computeNowPosition, isTripInProgress, timezoneNotice } from '../shared/tripNow.js';
import { nodeMapsLink } from './phone/gmaps.js';
import { directionsUrl, placeUrl, pointQuery } from './phone/gmaps.js';
import { FOLDED, downControl, normalizeSheet, sheetReducer, swipeAction, type SheetState } from './phone/sheet.js';
import { forgetTrip, loadTrip, loadView, saveTrip, saveView, type KV } from './phone/snapshotStore.js';

const at = (d: string, hhmm: string, tz: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return zonedLocalToUtcMs(d, h * 60 + m, tz);
};
const project = (tz: string, dates: string[]): Project => ({ id: 'p1', name: 'Trip', description: '', homeTimezone: tz, dates, createdAt: '', updatedAt: '' });
const blk = (id: string, tz: string, d: string, s: string, e: string, extra: Partial<TripBlock> = {}): TripBlock => ({
  id, projectId: 'p1', kind: 'activity', startUtc: at(d, s, tz), endUtc: at(d, e, tz), topic: id, location: '', address: '', lat: null, lng: null,
  category: 'sightseeing', travelMode: 'transit', durationText: '', costEstimate: '', notes: '', places: [], updatedBy: 'user', createdAt: '', updatedAt: '', ...extra,
});
const hotel = (id: string, slot: 'start' | 'end', d: string, tz: string, time = ''): DayHotel => ({
  id, projectId: 'p1', slot, localDate: d, localTimezone: tz, localTime: time, instantUtc: time ? at(d, time, tz) : null, name: id, location: '', address: '', lat: null, lng: null, notes: '', updatedAt: '',
});

const TOKYO = 'Asia/Tokyo';
const tokyoDays = () =>
  buildPhoneDays(
    project(TOKYO, ['2026-04-01', '2026-04-02']),
    [
      blk('b2', TOKYO, '2026-04-01', '13:00', '14:00'),
      blk('b1', TOKYO, '2026-04-01', '10:00', '11:30'),
      blk('t1', TOKYO, '2026-04-01', '11:30', '12:00', { kind: 'transition' }),
      blk('c1', TOKYO, '2026-04-02', '09:00', '10:00'),
    ],
    [hotel('hs', 'start', '2026-04-01', TOKYO, '08:45'), hotel('he', 'end', '2026-04-01', TOKYO)]
  );

// ---------- model ----------
test('buildPhoneDays: hotel start, blocks in time order, hotel end; numbering skips transitions', () => {
  const days = tokyoDays();
  assert.deepEqual(days[0].nodes.map((n) => n.key), ['hotel:hs', 'blk:b1', 'blk:t1', 'blk:b2', 'hotel:he']);
  assert.deepEqual(days[0].nodes.map((n) => n.ordinal), [null, 1, null, 2, null]);
  assert.equal(days[0].stopCount, 2);
  assert.equal(days[0].nodes[1].startLabel, '10:00');
  assert.deepEqual(days[1].nodes.map((n) => n.key), ['blk:c1']);
});

test('buildPhoneDays: blocks group by trip-timezone date, not UTC date', () => {
  // 07:00 JST on Apr 2 is still Apr 1 in UTC.
  const days = buildPhoneDays(project(TOKYO, ['2026-04-01', '2026-04-02']), [blk('early', TOKYO, '2026-04-02', '07:00', '08:00')], []);
  assert.equal(days[0].nodes.length, 0);
  assert.equal(days[1].nodes[0].key, 'blk:early');
});

test('buildPhoneDays: transitions know their neighbouring stops', () => {
  const t = tokyoDays()[0].nodes.find((n) => n.kind === 'transition')!;
  assert.equal(t.from?.label, 'b1');
  assert.equal(t.to?.label, 'b2');
});

// ---------- now ----------
const T = (d: string, hhmm: string, tz = TOKYO) => at(d, hhmm, tz);

test('now: block in progress gives minutes left and progress', () => {
  const pos = computeNowPosition(tokyoDays(), T('2026-04-01', '10:30'), TOKYO);
  assert.equal(pos.status, 'in');
  if (pos.status !== 'in') return;
  assert.equal(pos.nodeKey, 'blk:b1');
  assert.equal(pos.minutesLeft, 60);
  assert.ok(Math.abs(pos.progress - 30 / 90) < 1e-9);
});

test('now: start is inclusive, end exclusive (the next block takes over at its start)', () => {
  const at1130 = computeNowPosition(tokyoDays(), T('2026-04-01', '11:30'), TOKYO);
  assert.equal(at1130.status === 'in' && at1130.nodeKey, 'blk:t1');
  const at1200 = computeNowPosition(tokyoDays(), T('2026-04-01', '12:00'), TOKYO);
  assert.equal(at1200.status, 'gap');
});

test('now: a gap puts the pointer before the next item and names the next activity', () => {
  const pos = computeNowPosition(tokyoDays(), T('2026-04-01', '12:20'), TOKYO);
  assert.deepEqual(pos, { status: 'gap', dayIndex: 0, beforeKey: 'blk:b2', nextKey: 'blk:b2', minutesToNext: 40 });
});

test('now: before the first block lands after a timed start hotel only once it has started', () => {
  const early = computeNowPosition(tokyoDays(), T('2026-04-01', '08:00'), TOKYO);
  assert.equal(early.status === 'gap' && early.beforeKey, 'hotel:hs');
  const afterHotel = computeNowPosition(tokyoDays(), T('2026-04-01', '09:00'), TOKYO);
  assert.equal(afterHotel.status === 'gap' && afterHotel.beforeKey, 'blk:b1');
});

test('now: after the last block the pointer sits before a flexible end hotel', () => {
  const pos = computeNowPosition(tokyoDays(), T('2026-04-01', '20:00'), TOKYO);
  assert.deepEqual(pos, { status: 'gap', dayIndex: 0, beforeKey: 'hotel:he', nextKey: null, minutesToNext: null });
});

test('now: outside the trip dates', () => {
  assert.deepEqual(computeNowPosition(tokyoDays(), T('2026-03-30', '12:00'), TOKYO), { status: 'outside', relation: 'before' });
  assert.deepEqual(computeNowPosition(tokyoDays(), T('2026-04-05', '12:00'), TOKYO), { status: 'outside', relation: 'after' });
  assert.equal(isTripInProgress(computeNowPosition(tokyoDays(), T('2026-04-05', '12:00'), TOKYO)), false);
  const gappy = buildPhoneDays(project(TOKYO, ['2026-04-01', '2026-04-03']), [], []);
  assert.deepEqual(computeNowPosition(gappy, T('2026-04-02', '12:00'), TOKYO), { status: 'outside', relation: 'between' });
});

test('now: uses the trip timezone, not the phone: 20:30Z is already Apr 2 in Tokyo', () => {
  const nowMs = Date.UTC(2026, 3, 1, 20, 30); // Apr 1 13:30 in Los Angeles, Apr 2 05:30 in Tokyo
  const pos = computeNowPosition(tokyoDays(), nowMs, TOKYO);
  assert.equal(pos.status === 'gap' && pos.dayIndex, 1);
  assert.equal(pos.status === 'gap' && pos.beforeKey, 'blk:c1');
});

test('now: DST spring-forward day (New York 2026-03-08, 02:00 -> 03:00)', () => {
  const NY = 'America/New_York';
  const days = buildPhoneDays(project(NY, ['2026-03-07', '2026-03-08']), [
    blk('late', NY, '2026-03-07', '23:00', '23:59'),
    blk('brunch', NY, '2026-03-08', '03:30', '05:00'),
  ], []);
  // 01:59 EST and 03:00 EDT are one minute apart.
  const justBefore = zonedLocalToUtcMs('2026-03-08', 119, NY);
  const justAfter = justBefore + 60_000;
  assert.equal(computeNowPosition(days, justBefore, NY).status === 'gap' && (computeNowPosition(days, justBefore, NY) as { beforeKey: string }).beforeKey, 'blk:brunch');
  const after = computeNowPosition(days, justAfter, NY);
  assert.equal(after.status === 'gap' && after.minutesToNext, 30);
  // 03:30 local really is 3:30 EDT = 07:30Z
  assert.equal(computeNowPosition(days, Date.UTC(2026, 2, 8, 7, 45), NY).status, 'in');
  // 06:45Z would be 01:45 EST / 02:45 EDT depending on the side: it is 01:45 EST, still before the block.
  assert.equal(computeNowPosition(days, Date.UTC(2026, 2, 8, 6, 45), NY).status, 'gap');
});

test('now: DST fall-back day (New York 2026-11-01) keeps the 01:30 hour that happens twice distinct', () => {
  const NY = 'America/New_York';
  const first = Date.UTC(2026, 10, 1, 5, 30); // 01:30 EDT
  const second = Date.UTC(2026, 10, 1, 6, 30); // 01:30 EST
  const b: TripBlock = { ...blk('x', NY, '2026-11-01', '00:00', '01:00'), startUtc: first, endUtc: second };
  const days = buildPhoneDays(project(NY, ['2026-11-01']), [b], []);
  assert.equal(computeNowPosition(days, first + 30 * 60000, NY).status, 'in');
  assert.equal(computeNowPosition(days, second, NY).status, 'gap'); // the same wall-clock 01:30, an hour later
});

test('now: an overnight block is still in progress after midnight, and after the last day ends', () => {
  const days = buildPhoneDays(project(TOKYO, ['2026-04-01', '2026-04-02']), [
    blk('night', TOKYO, '2026-04-01', '23:00', '23:30', { endUtc: at('2026-04-02', '02:00', TOKYO) }),
    blk('last', TOKYO, '2026-04-02', '22:00', '23:00', { endUtc: at('2026-04-03', '01:00', TOKYO) }),
  ], []);
  const a = computeNowPosition(days, T('2026-04-02', '01:00'), TOKYO);
  assert.equal(a.status === 'in' && a.nodeKey, 'blk:night');
  assert.equal(a.status === 'in' && a.dayIndex, 0);
  assert.equal(a.status === 'in' && a.minutesLeft, 60);
  const b = computeNowPosition(days, T('2026-04-03', '00:30'), TOKYO); // trip-local date is past the last day
  assert.equal(b.status === 'in' && b.nodeKey, 'blk:last');
  assert.equal(computeNowPosition(days, T('2026-04-03', '01:00'), TOKYO).status, 'outside');
});

test('timezone notice: only when offsets differ; names both zones and the gap', () => {
  const now = Date.UTC(2026, 3, 1, 12, 0);
  const n = timezoneNotice(TOKYO, 'America/Los_Angeles', now)!;
  assert.equal(n.text, 'Times are Tokyo time (JST). Your phone is on PDT, 16h behind the trip.');
  assert.equal(timezoneNotice(TOKYO, TOKYO, now), null);
  assert.equal(timezoneNotice(TOKYO, 'Asia/Seoul', now), null, 'same offset, no notice');
  assert.match(timezoneNotice(TOKYO, 'Asia/Kolkata', now)!.text, /3h 30m behind/);
  assert.match(timezoneNotice('America/Los_Angeles', TOKYO, now)!.text, /16h ahead of/);
  assert.equal(timezoneNotice(TOKYO, 'Not/AZone', now), null);
});

test('timezone notice follows DST at the moment of "now"', () => {
  const winter = Date.UTC(2026, 0, 15, 12, 0);
  assert.match(timezoneNotice(TOKYO, 'America/Los_Angeles', winter)!.text, /PST, 17h behind/);
});

// ---------- Google Maps links ----------
test('placeUrl: name + address; coordinates only when there is neither; encoded', () => {
  assert.equal(placeUrl({ name: 'Senso-ji', address: 'Asakusa', lat: 35.7147, lng: 139.7966 }), 'https://www.google.com/maps/search/?api=1&query=Senso-ji%2C%20Asakusa');
  assert.equal(placeUrl({ name: 'Senso-ji', lat: 35.7147, lng: 139.7966 }), 'https://www.google.com/maps/search/?api=1&query=Senso-ji');
  assert.equal(placeUrl({ lat: 35.7147, lng: 139.7966 }), 'https://www.google.com/maps/search/?api=1&query=35.7147%2C139.7966');
  assert.equal(placeUrl({ name: 'Café & Bar', address: '1-2-3 Ginza' }), 'https://www.google.com/maps/search/?api=1&query=Caf%C3%A9%20%26%20Bar%2C%201-2-3%20Ginza');
  assert.equal(placeUrl({ name: 'Same', address: 'Same' }), 'https://www.google.com/maps/search/?api=1&query=Same');
  assert.equal(placeUrl({ lat: 1, lng: null, name: 'X' }), 'https://www.google.com/maps/search/?api=1&query=X');
  assert.equal(placeUrl({}), null);
  assert.equal(pointQuery({ lat: 0, lng: 0 }), '0,0', 'zero is a coordinate');
  assert.equal(pointQuery({ lat: NaN, lng: 1, name: 'N' }), 'N');
});

test('directionsUrl: origin, destination and the transition travel mode', () => {
  assert.equal(
    directionsUrl({ lat: 35.1, lng: 139.2 }, { name: 'Skytree', address: 'Oshiage', lat: 35.7, lng: 139.8 }, 'walking'),
    'https://www.google.com/maps/dir/?api=1&origin=35.1%2C139.2&destination=Skytree%2C%20Oshiage&travelmode=walking'
  );
  assert.match(directionsUrl({ name: 'A' }, { name: 'B' }, 'bicycling')!, /travelmode=bicycling$/);
  assert.match(directionsUrl({ name: 'A' }, { name: 'B' }, 'bogus' as never)!, /travelmode=transit$/);
  assert.equal(directionsUrl({ name: 'A' }, {}, 'transit'), null);
  assert.equal(directionsUrl({}, { name: 'B' }, 'driving'), 'https://www.google.com/maps/dir/?api=1&destination=B&travelmode=driving');
});

// ---------- snapshot store ----------
function memStore(opts: { failSet?: (key: string, n: number) => boolean } = {}): KV & { data: Map<string, string> } {
  const data = new Map<string, string>();
  let sets = 0;
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      if (opts.failSet?.(k, ++sets)) throw new Error('QuotaExceededError');
      data.set(k, v);
    },
    removeItem: (k) => void data.delete(k),
    keys: () => [...data.keys()],
  };
}
const trip = () => ({ project: project(TOKYO, ['2026-04-01']), blocks: [blk('b1', TOKYO, '2026-04-01', '10:00', '11:00')], hotels: [hotel('h', 'start', '2026-04-01', TOKYO)], todos: [], currentVersionNum: 3 });

test('snapshot store: round trip', () => {
  const s = memStore();
  assert.deepEqual(saveTrip('p1', trip(), 1234, s), { ok: true });
  const back = loadTrip('p1', s)!;
  assert.equal(back.savedAt, 1234);
  assert.equal(back.project.name, 'Trip');
  assert.equal(back.blocks[0].id, 'b1');
  assert.equal(back.currentVersionNum, 3);
  assert.equal(loadTrip('other', s), null);
});

test('snapshot store: unavailable storage (private mode) never throws', () => {
  assert.deepEqual(saveTrip('p1', trip(), 1, null), { ok: false, reason: 'unavailable' });
  assert.equal(loadTrip('p1', null), null);
  assert.equal(saveView('p1', { sel: null, level: 0, dayIndex: 0 }, null), false);
  assert.equal(loadView('p1', null), null);
  const throwing: KV = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); }, keys: () => { throw new Error('denied'); } };
  assert.deepEqual(saveTrip('p1', trip(), 1, throwing), { ok: false, reason: 'quota' });
  assert.equal(loadTrip('p1', throwing), null);
  assert.equal(loadView('p1', throwing), null);
  assert.equal(saveView('p1', { sel: null, level: 0, dayIndex: 0 }, throwing), false);
  forgetTrip('p1', throwing);
});

test('snapshot store: quota error evicts other trips and retries; a failed save keeps the old copy', () => {
  const s = memStore({ failSet: (_k, n) => n === 3 });
  saveTrip('other', trip(), 1, s);
  saveTrip('p1', trip(), 2, s);
  assert.ok(s.getItem('tripcanvas_phone_snapshot_v1:p1'));
  // 3rd set (this one) throws -> evict 'other' and retry
  assert.deepEqual(saveTrip('p1', { ...trip(), currentVersionNum: 9 }, 3, s), { ok: true });
  assert.equal(s.getItem('tripcanvas_phone_snapshot_v1:other'), null);
  assert.equal(loadTrip('p1', s)!.currentVersionNum, 9);

  const alwaysFull = memStore({ failSet: (_k, n) => n > 1 });
  saveTrip('p1', trip(), 1, alwaysFull);
  assert.deepEqual(saveTrip('p1', { ...trip(), currentVersionNum: 7 }, 2, alwaysFull), { ok: false, reason: 'quota' });
  assert.equal(loadTrip('p1', alwaysFull)!.currentVersionNum, 3, 'old copy still readable');
});

test('snapshot store: a copy with missing block fields is rejected rather than crashing the render', () => {
  const s = memStore();
  saveTrip('p1', trip(), 1, s);
  const raw = JSON.parse(s.getItem('tripcanvas_phone_snapshot_v1:p1')!);
  delete raw.blocks[0].places;
  s.setItem('tripcanvas_phone_snapshot_v1:p1', JSON.stringify(raw));
  assert.equal(loadTrip('p1', s), null);
});

test('snapshot store: corrupt or foreign data is rejected', () => {
  const s = memStore();
  for (const bad of ['{not json', 'null', '[]', '{"v":2}', JSON.stringify({ v: 1, savedAt: 1, project: { id: 'zzz', name: 'x', homeTimezone: 'UTC', dates: [] }, blocks: [], hotels: [], todos: [] }),
    JSON.stringify({ v: 1, savedAt: 1, project: { id: 'p1', name: 'x', homeTimezone: 'UTC', dates: [] }, blocks: [{ id: 'b' }], hotels: [], todos: [] })]) {
    s.setItem('tripcanvas_phone_snapshot_v1:p1', bad);
    assert.equal(loadTrip('p1', s), null, bad);
  }
});

test('view state: persists and sanitises', () => {
  const s = memStore();
  assert.equal(saveView('p1', { sel: 'blk:b1', level: 2, dayIndex: 1 }, s), true);
  assert.deepEqual(loadView('p1', s), { sel: 'blk:b1', level: 2, dayIndex: 1 });
  s.setItem('tripcanvas_phone_view_v1:p1', JSON.stringify({ sel: 5, level: 99, dayIndex: -3 }));
  assert.deepEqual(loadView('p1', s), { sel: null, level: 0, dayIndex: 0 });
  forgetTrip('p1', s);
  assert.equal(loadView('p1', s), null);
});

// ---------- sheet state machine ----------
const run = (start: SheetState, ...actions: Parameters<typeof sheetReducer>[1][]) => actions.reduce(sheetReducer, start);

test('sheet: folded -> select shows the peek bar; tapping the selected item folds everything', () => {
  assert.deepEqual(run(FOLDED, { type: 'tap', key: 'a' }), { sel: 'a', level: 1 });
  assert.deepEqual(run(FOLDED, { type: 'tap', key: 'a' }, { type: 'tap', key: 'a' }), FOLDED);
  assert.deepEqual(run({ sel: 'a', level: 3 }, { type: 'tap', key: 'a' }), FOLDED);
});

test('sheet: selecting another item keeps the level (map stays open and recentres)', () => {
  assert.deepEqual(run({ sel: 'a', level: 2 }, { type: 'tap', key: 'b' }), { sel: 'b', level: 2 });
  assert.deepEqual(run({ sel: 'a', level: 2 }, { type: 'select', key: 'b' }), { sel: 'b', level: 2 });
});

test('sheet: up goes one level at a time and stops at details; nothing selected = nothing happens', () => {
  assert.deepEqual(run({ sel: 'a', level: 1 }, { type: 'up' }), { sel: 'a', level: 2 });
  assert.deepEqual(run({ sel: 'a', level: 1 }, { type: 'up' }, { type: 'up' }, { type: 'up' }), { sel: 'a', level: 3 });
  assert.deepEqual(run(FOLDED, { type: 'up' }), FOLDED);
});

test('sheet: down steps details -> map -> peek -> folded', () => {
  let s: SheetState = { sel: 'a', level: 3 };
  s = sheetReducer(s, { type: 'down' });
  assert.equal(s.level, 2);
  s = sheetReducer(s, { type: 'down' });
  assert.equal(s.level, 1);
  s = sheetReducer(s, { type: 'down' });
  assert.deepEqual(s, FOLDED);
  assert.deepEqual(sheetReducer(FOLDED, { type: 'down' }), FOLDED);
  assert.equal(downControl(1), 'close');
  assert.equal(downControl(2), 'collapse');
  assert.equal(downControl(3), 'collapse');
});

test('sheet: toggleMap and fold', () => {
  assert.equal(run({ sel: 'a', level: 1 }, { type: 'toggleMap' }).level, 2);
  assert.equal(run({ sel: 'a', level: 2 }, { type: 'toggleMap' }).level, 1);
  assert.equal(run({ sel: 'a', level: 3 }, { type: 'toggleMap' }).level, 2);
  assert.deepEqual(run({ sel: 'a', level: 3 }, { type: 'fold' }), FOLDED);
});

test('sheet: swipes map to up/down above a threshold', () => {
  assert.deepEqual(swipeAction(-40), { type: 'up' });
  assert.deepEqual(swipeAction(40), { type: 'down' });
  assert.equal(swipeAction(10), null);
  assert.equal(swipeAction(-23), null);
});

test('sheet: restored state is made consistent', () => {
  assert.deepEqual(normalizeSheet(null, 2), FOLDED);
  assert.deepEqual(normalizeSheet('gone', 2, () => false), FOLDED);
  assert.deepEqual(normalizeSheet('a', 0), { sel: 'a', level: 1 });
  assert.deepEqual(normalizeSheet('a', 9), { sel: 'a', level: 3 });
  assert.deepEqual(normalizeSheet('a', 'x'), { sel: 'a', level: 1 });
  assert.deepEqual(normalizeSheet('a', 2, (k) => k === 'a'), { sel: 'a', level: 2 });
});

// ---------------------------------------------------------------- agent session / presence

import { buildAgentPrompt, loadSessionId, mcpUrlForSession, saveSessionId } from './phone/agentSession.js';
import { buildReport, chooseFix, signature, surfaceForLevel, visibleRange } from './phone/presence.js';

test('visibleRange: first and last item overlapping the viewport, in list order', () => {
  const boxes = [
    { key: 'a', top: -80, bottom: -10 },
    { key: 'b', top: -20, bottom: 40 },
    { key: 'c', top: 60, bottom: 120 },
    { key: 'd', top: 300, bottom: 360 },
    { key: 'e', top: 420, bottom: 480 },
  ];
  assert.deepEqual(visibleRange(boxes, 0, 400), { first: 'b', last: 'd' });
  assert.deepEqual(visibleRange(boxes, 0, 300), { first: 'b', last: 'c' }, 'an item that only touches the edge is not visible');
  assert.deepEqual(visibleRange([], 0, 100), { first: null, last: null });
  assert.deepEqual(visibleRange(boxes, 1000, 1100), { first: null, last: null });
});

test('buildReport: surface follows the sheet level; the map only travels with map/details', () => {
  const map = { center: { lat: 1, lng: 2 }, zoom: 13, bounds: null };
  const base = { dayIndex: 1, range: { first: 'blk:a', last: 'blk:b' }, map, online: true, timezone: 'Asia/Tokyo', now: 5 };
  assert.equal(surfaceForLevel(0), 'list');
  assert.equal(surfaceForLevel(1), 'list');
  assert.equal(surfaceForLevel(2), 'map');
  assert.equal(surfaceForLevel(3), 'details');
  assert.equal(buildReport({ ...base, level: 1, background: false }).map, null);
  assert.deepEqual(buildReport({ ...base, level: 2, background: false }).map, map);
  const bg = buildReport({ ...base, level: 2, background: true });
  assert.equal(bg.surface, 'background');
  assert.equal(bg.map, null);
});

test('signature ignores the clock but sees every visible change', () => {
  const base = { level: 0 as const, dayIndex: 0, range: { first: 'a', last: 'b' }, map: null, background: false, online: true, timezone: 'UTC' };
  const a = signature(buildReport({ ...base, now: 1 }));
  assert.equal(a, signature(buildReport({ ...base, now: 99999 })));
  assert.notEqual(a, signature(buildReport({ ...base, now: 1, range: { first: 'a', last: 'c' } })));
  assert.notEqual(a, signature(buildReport({ ...base, now: 1, online: false })));
  assert.notEqual(a, signature(buildReport({ ...base, now: 1, dayIndex: 1 })));
});

test('agent prompt names the session id and the MCP address; the id round-trips through storage', () => {
  const p = buildAgentPrompt('sess_abc123', 'https://trips.example/mcp');
  assert.match(p, /sessionId "sess_abc123"/);
  assert.match(p, /https:\/\/trips\.example\/mcp\?session=sess_abc123/);
  assert.match(p, /get_active_context/);
  assert.equal(mcpUrlForSession('s 1', 'http://x/mcp'), 'http://x/mcp?session=s%201');

  const mem = new Map<string, string>();
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  assert.equal(loadSessionId('p1', store), null);
  saveSessionId('p1', 'sess_abc123', store);
  assert.equal(loadSessionId('p1', store), 'sess_abc123');
  mem.set('tc.phone.session.p1', 'not valid!!');
  assert.equal(loadSessionId('p1', store), null, 'a corrupted value is ignored');
});

test('buildReport: coordinates travel only while sharing works; small moves do not change the signature', () => {
  const fix = { lat: 35.7, lng: 139.7, accuracyM: 12, at: 1000 };
  const base = { level: 0 as const, dayIndex: 0, range: { first: null, last: null }, map: null, background: false, online: true, timezone: 'UTC', now: 5 };
  assert.equal(buildReport({ ...base, fix, locationState: 'granted' }).location?.lat, 35.7);
  assert.equal(buildReport({ ...base, fix, locationState: 'granted' }).locationAt, 1000);
  for (const st of ['off', 'denied', 'unavailable'] as const) {
    const r = buildReport({ ...base, fix, locationState: st });
    assert.equal(r.location, null, `no coordinates when ${st}`);
    assert.equal(r.locationAt, null);
    assert.equal(r.locationState, st);
  }
  assert.equal(buildReport({ ...base }).locationState, 'off');
});

test('chooseFix: jitter near a boundary keeps the last reported fix; a real move or a minute refreshes it', () => {
  const at = (lat: number, lng: number, t: number) => ({ lat, lng, accuracyM: 10, at: t });
  const a = at(35.7, 139.7, 0);
  assert.equal(chooseFix(null, a, 0), a);
  assert.equal(chooseFix(a, null, 1000), null);
  // wobbling across the old grid line (35.70025 / 35.69975) never changes what is reported
  assert.equal(chooseFix(a, at(35.70026, 139.7, 5000), 5000), a);
  assert.equal(chooseFix(a, at(35.69974, 139.70002, 9000), 9000), a);
  const far = at(35.702, 139.7, 10_000); // ~220 m
  assert.equal(chooseFix(a, far, 10_000), far);
  const later = at(35.70001, 139.7, 61_000);
  assert.equal(chooseFix(a, later, 61_000), later, 'refreshes after a minute');
});

import { CHANGED_TTL_MS, agentChangedKeys, changeToast, mergeChanged } from './phone/changes.js';

test('agentChangedKeys: only blocks an agent wrote that are new or newer than our copy', () => {
  const b = (id: string, by: 'user' | 'agent', at: string) => ({ id, updatedBy: by, updatedAt: at }) as unknown as TripBlock;
  const prev = [b('a', 'user', '1'), b('b', 'agent', '1'), b('c', 'agent', '1')];
  const next = [b('a', 'agent', '2'), b('b', 'agent', '1'), b('c', 'user', '2'), b('d', 'agent', '1'), b('e', 'user', '1')];
  assert.deepEqual(agentChangedKeys(prev, next), ['blk:a', 'blk:d']);
  assert.deepEqual(agentChangedKeys(prev, prev), []);
  assert.equal(changeToast(1), 'Agent updated 1 item');
  assert.equal(changeToast(3), 'Agent updated 3 items');
});

test('mergeChanged: adds, expires after a day, forgets items that no longer exist', () => {
  const now = 10 * CHANGED_TTL_MS;
  const exists = (k: string) => k !== 'blk:gone';
  const m = mergeChanged({ 'blk:old': now - CHANGED_TTL_MS - 1, 'blk:keep': now - 1000, 'blk:gone': now - 5 }, ['blk:new', 'blk:gone'], now, exists);
  assert.deepEqual(Object.keys(m).sort(), ['blk:keep', 'blk:new']);
  assert.equal(m['blk:new'], now);
});

import { hasCoords, loadShowPlaces, placeNumber, placesForNode, saveShowPlaces } from './phone/placePins.js';

test('placesForNode: only a single activity has places to draw', () => {
  const places = [
    { id: 'p1', type: 'sight' as const, title: 'Gate', address: '', lat: 35.7, lng: 139.8 },
    { id: 'p2', type: 'shop' as const, title: 'Stall', address: '', lat: null, lng: null },
  ];
  const act = blk('a', TOKYO, '2026-04-01', '10:00', '11:00', { places });
  const days = buildPhoneDays(project(TOKYO, ['2026-04-01']), [act, blk('b', TOKYO, '2026-04-01', '12:00', '13:00', { places })], [hotel('h', 'start', '2026-04-01', TOKYO, '08:00')]);
  const nodes = days[0].nodes;
  const a = nodes.find((n) => n.key === 'blk:a')!;
  assert.deepEqual(placesForNode(a), places);
  assert.deepEqual(placesForNode(null), []);
  assert.deepEqual(placesForNode(nodes.find((n) => n.kind === 'transition')!), []);
  assert.deepEqual(placesForNode(nodes.find((n) => n.kind === 'hotel-start')!), []);
});

test('place pins: coordinates check, numbering in block order, remembered toggle', () => {
  const ok = { id: 'p1', type: 'cafe' as const, title: 'x', address: '', lat: 1, lng: 2 };
  assert.equal(hasCoords(ok), true);
  assert.equal(hasCoords({ ...ok, lat: null }), false);
  assert.equal(hasCoords({ ...ok, lng: Number.NaN }), false);
  assert.equal(placeNumber([ok, { ...ok, id: 'p2' }], 'p2'), 2);
  assert.equal(placeNumber([ok], 'nope'), 0);

  const mem = new Map<string, string>();
  const kv = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  assert.equal(loadShowPlaces(kv), true, 'on by default');
  saveShowPlaces(false, kv);
  assert.equal(loadShowPlaces(kv), false);
  saveShowPlaces(true, kv);
  assert.equal(loadShowPlaces(kv), true);
  const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  assert.equal(loadShowPlaces(broken), true);
  assert.doesNotThrow(() => saveShowPlaces(false, broken));
});

import { DOUBLE_TAP_MS, isSecondTap, zoomFromDrag } from './phone/zoomMath.js';
import { lineDistance, pickSpot, transitionEnds } from './phone/measure.js';

test('one-hand zoom: a second tap is quick and close; dragging down zooms in, clamped', () => {
  const a = { t: 1000, x: 100, y: 100 };
  assert.equal(isSecondTap(null, a), false);
  assert.equal(isSecondTap(a, { t: 1000 + DOUBLE_TAP_MS, x: 110, y: 105 }), true);
  assert.equal(isSecondTap(a, { t: 1000 + DOUBLE_TAP_MS + 1, x: 100, y: 100 }), false, 'too slow');
  assert.equal(isSecondTap(a, { t: 1100, x: 160, y: 100 }), false, 'too far');
  assert.equal(zoomFromDrag(14, 0, 1, 19), 14);
  assert.equal(zoomFromDrag(14, 90, 1, 19), 15, 'down = in');
  assert.equal(zoomFromDrag(14, -45, 1, 19), 13.5, 'up = out');
  assert.equal(zoomFromDrag(14, 9000, 1, 19), 19);
  assert.equal(zoomFromDrag(14, -9000, 1, 19), 1);
});

test('measure: first/second pick, third restarts, same pin clears; straight-line text only', () => {
  const s = (id: string, lat = 0, lng = 0) => ({ id, lat, lng });
  assert.deepEqual(pickSpot([], s('a')).map((x) => x.id), ['a']);
  assert.deepEqual(pickSpot([s('a')], s('b')).map((x) => x.id), ['a', 'b']);
  assert.deepEqual(pickSpot([s('a'), s('b')], s('c')).map((x) => x.id), ['c']);
  assert.deepEqual(pickSpot([s('a')], s('a')), []);
  // Kaminarimon -> Senso-ji hall, about 410 m; no minutes, no "walk"
  const d = lineDistance({ lat: 35.7111, lng: 139.7966 }, { lat: 35.7148, lng: 139.7967 });
  assert.match(d, /^4\d0 m$/);
  assert.equal(lineDistance({ lat: 35.7149, lng: 139.7968 }, { lat: 35.7101, lng: 139.8107 }, 'metric'), '1.4 km');
  assert.equal(lineDistance({ lat: 35.7111, lng: 139.7966 }, { lat: 35.7148, lng: 139.7967 }, 'imperial'), '0.3 mi');
});

test('transitionEnds: both ends or nothing', () => {
  const n = (over: object) => ({ kind: 'transition', from: { lat: 1, lng: 2 }, to: { lat: 3, lng: 4 }, ...over }) as never;
  assert.deepEqual(transitionEnds(n({})), { from: { lat: 1, lng: 2 }, to: { lat: 3, lng: 4 } });
  assert.deepEqual(transitionEnds(n({ from: { lat: 0, lng: 0 } }))?.from, { lat: 0, lng: 0 }, 'zero is a coordinate');
  assert.equal(transitionEnds(n({ to: { lat: null, lng: 4 } })), null);
  assert.equal(transitionEnds(n({ from: null })), null);
  assert.equal(transitionEnds(n({ kind: 'activity' })), null);
  assert.equal(transitionEnds(n({ from: { lat: NaN, lng: 2 } })), null, 'non-finite is not a coordinate');
  assert.equal(transitionEnds(null), null);
});

test('nodeMapsLink: place + address only; never a title (activity, hotel, transition)', () => {
  const q = (n: object) => decodeURIComponent((nodeMapsLink(n as never)?.href ?? '').split(/query=|destination=/)[1] ?? '');
  assert.equal(q({ kind: 'activity', title: 'Senso-ji', block: { location: 'Asakusa', address: '2-3-1 Asakusa', lat: 1, lng: 2 } }), 'Asakusa, 2-3-1 Asakusa');
  assert.equal(q({ kind: 'activity', title: 'Senso-ji', block: { location: '', address: '', lat: 1, lng: 2 } }), '1,2', 'title only: coordinates, not the title');
  assert.equal(nodeMapsLink({ kind: 'activity', title: 'Senso-ji', block: { location: '', address: '', lat: null, lng: null } } as never), null);
  assert.equal(q({ kind: 'hotel-start', title: 'Hotel Gracery', hotel: { name: 'Hotel Gracery', location: 'Hotel Gracery', address: '1-19-1 Kabukicho', lat: 1, lng: 2 } }), '1-19-1 Kabukicho');
  const ep = (place: string, address: string) => ({ label: 'Some Title', location: 'Some Title', place, address, lat: 1, lng: 2 });
  const href = nodeMapsLink({ kind: 'transition', block: { travelMode: 'walking' }, from: ep('', '1-1 A'), to: ep('Skytree Town', '2-2 B') } as never)!.href;
  assert.match(decodeURIComponent(href), /origin=1-1 A&destination=Skytree Town, 2-2 B&/);
  assert.doesNotMatch(href, /Some/);
});
