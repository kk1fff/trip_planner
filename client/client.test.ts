import test from 'node:test';
import assert from 'node:assert/strict';
import { computeDayFits, haversineKm } from './candidate.js';
import { computeLanes } from './lanes.js';
import { projectIdForVersionedWrite, SerialQueue, tokenNumber, VersionTracker } from './versionSync.js';
import { zonedLocalToUtcMs } from '../shared/timezone.js';
import type { DayHotel, TripBlock } from '../shared/types.js';

const TZ = 'Asia/Tokyo';
const at = (d: string, hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return zonedLocalToUtcMs(d, h * 60 + m, TZ);
};
const blk = (id: string, d: string, s: string, e: string, lat: number | null, lng: number | null, extra: Partial<TripBlock> = {}): TripBlock => ({
  id, projectId: 'p', kind: 'activity', startUtc: at(d, s), endUtc: at(d, e), topic: id, location: '', address: '', lat, lng,
  category: 'activity', travelMode: 'transit', durationText: '', costEstimate: '', notes: '', places: [], updatedBy: 'user', createdAt: '', updatedAt: '', ...extra,
});
const hotel = (id: string, slot: 'start' | 'end', d: string, lat: number, lng: number): DayHotel => ({
  id, projectId: 'p', slot, localDate: d, localTimezone: TZ, localTime: '', instantUtc: null, name: id, location: '', address: '', lat, lng, notes: '', updatedAt: '',
});

test('haversineKm', () => {
  assert.equal(haversineKm(35, 139, 35, 139), 0);
  const tokyoOsaka = haversineKm(35.6812, 139.7671, 34.7025, 135.4959);
  assert.ok(tokyoOsaka > 395 && tokyoOsaka < 405, `Tokyo-Osaka ≈ 400km, got ${tokyoOsaka}`);
  assert.ok(Math.abs(haversineKm(0, 0, 0, 1) - 111.19) < 0.2, '1° of longitude at the equator');
  assert.ok(Math.abs(haversineKm(10, 20, 30, 40) - haversineKm(30, 40, 10, 20)) < 1e-9, 'symmetric');
  assert.ok(haversineKm(-90, 0, 90, 0) > 20000, 'pole to pole');
});

test('computeDayFits: empty day is neutral, suggests 10:00 for an hour', () => {
  const [fit] = computeDayFits({ lat: 35.7, lng: 139.7 }, [], [], ['2026-04-01'], TZ);
  assert.equal(fit.empty, true);
  assert.equal(fit.stopCount, 0);
  assert.equal(fit.score, 4);
  assert.equal(fit.suggestStartUtc, at('2026-04-01', '10:00'));
  assert.equal(fit.suggestEndUtc, at('2026-04-01', '11:00'));
  assert.equal(fit.gapMin, 14 * 60);
});

test('computeDayFits: prefers the nearby day and slots between neighbours', () => {
  const cand = { lat: 35.7148, lng: 139.7967 }; // Asakusa
  const blocks = [
    blk('near-a', '2026-04-01', '09:00', '10:00', 35.7100, 139.7900),
    blk('near-b', '2026-04-01', '15:00', '16:00', 35.7200, 139.8000),
    blk('far', '2026-04-02', '09:00', '10:00', 34.9671, 135.7727), // Kyoto
    blk('no-coords', '2026-04-03', '09:00', '10:00', null, null),
    blk('trans', '2026-04-03', '10:00', '11:00', 35.7, 139.8, { kind: 'transition' }),
  ];
  const fits = computeDayFits(cand, blocks, [], ['2026-04-01', '2026-04-02', '2026-04-03'], TZ);
  assert.equal(fits[0].dateStr, '2026-04-01', 'closest day ranks first');
  assert.equal(fits[0].stopCount, 2);
  assert.ok(fits[0].extraKm < 3);
  assert.equal(fits[0].suggestStartUtc, at('2026-04-01', '10:00'), 'starts when the previous stop ends');
  assert.equal(fits[0].suggestEndUtc, at('2026-04-01', '11:00'));
  assert.equal(fits[0].prevLabel, 'near-a');
  assert.equal(fits[0].nextLabel, 'near-b');
  assert.deepEqual(fits[0].nodeKeys, ['blk:near-a', 'blk:near-b']);
  assert.equal(fits[0].neighbors.length, 2);

  const far = fits.find((f) => f.dateStr === '2026-04-02')!;
  assert.ok(far.extraKm > 300, 'Kyoto is ~370km away');
  assert.ok(far.score > fits[0].score);
  const noCoord = fits.find((f) => f.dateStr === '2026-04-03')!;
  assert.equal(noCoord.empty, true, 'transitions and coordinate-less blocks are ignored');
  // results are sorted by score ascending
  assert.deepEqual([...fits].map((f) => f.score), [...fits].map((f) => f.score).sort((a, b) => a - b));
});

test('computeDayFits: penalises tight gaps and counts hotels as route anchors', () => {
  const cand = { lat: 35.0, lng: 139.0 };
  const tight = computeDayFits(cand, [blk('a', '2026-04-01', '08:00', '21:50', 35.0, 139.0)], [], ['2026-04-01'], TZ)[0];
  assert.equal(tight.gapMin, 0, 'ties go to the first slot: zero minutes free before an 08:00 block');
  assert.ok(tight.score >= 3, 'tight gap is penalised');

  const withHotels = computeDayFits(cand, [], [hotel('h1', 'start', '2026-04-01', 35.1, 139.1), hotel('h2', 'end', '2026-04-01', 35.2, 139.2)], ['2026-04-01'], TZ)[0];
  assert.equal(withHotels.empty, false);
  assert.equal(withHotels.stopCount, 0, 'hotels are anchors, not stops');
  assert.deepEqual(withHotels.nodeKeys, ['hotel:h1', 'hotel:h2']);
  assert.ok(withHotels.nearestKm! > 0);
  assert.equal(withHotels.nearestLabel, 'h1');

  // blocks with null coords at a hotel with null coords never crash
  assert.doesNotThrow(() => computeDayFits(cand, [], [{ ...hotel('h3', 'start', '2026-04-01', 0, 0), lat: null, lng: null }], ['2026-04-01'], TZ));
});

test('computeDayFits: a block belongs to the day it starts on in the display timezone', () => {
  const b = blk('late', '2026-04-01', '23:30', '23:45', 35.7, 139.7);
  assert.equal(computeDayFits({ lat: 35.7, lng: 139.7 }, [b], [], ['2026-04-01'], TZ)[0].stopCount, 1);
  assert.equal(computeDayFits({ lat: 35.7, lng: 139.7 }, [b], [], ['2026-04-02'], TZ)[0].stopCount, 0);
});

const seg = (id: string, startMin: number, endMin: number, part = 'full', dateStr = '2026-04-01') => ({ block: { id }, part, dateStr, startMin, endMin });
const key = (id: string, part = 'full', dateStr = '2026-04-01') => `${id}_${part}_${dateStr}`;

test('computeLanes: non-overlapping and touching blocks stay single-lane', () => {
  const { info, bands } = computeLanes([seg('a', 60, 120), seg('b', 120, 180), seg('c', 300, 360)]);
  for (const id of ['a', 'b', 'c']) {
    assert.deepEqual(info.get(key(id)), { lane: 0, lanes: 1, overlaps: 0 }, id);
  }
  assert.equal(bands.length, 0, 'touching blocks do not count as overlapping');
});

test('computeLanes: overlapping blocks get side-by-side lanes and an overlap band', () => {
  const { info, bands } = computeLanes([seg('a', 60, 180), seg('b', 120, 240)]);
  assert.equal(info.get(key('a'))!.lanes, 2);
  assert.notEqual(info.get(key('a'))!.lane, info.get(key('b'))!.lane);
  assert.equal(info.get(key('a'))!.overlaps, 1);
  assert.deepEqual(bands, [{ top: 120, bottom: 180 }]);
});

test('computeLanes: lanes are reused once a column frees up, clusters are independent', () => {
  const { info } = computeLanes([
    seg('long', 0, 300),
    seg('x', 30, 90),
    seg('y', 100, 160), // fits in x's lane after x ends
    seg('later', 400, 460), // separate cluster
  ]);
  assert.equal(info.get(key('long'))!.lanes, 2);
  assert.equal(info.get(key('x'))!.lane, info.get(key('y'))!.lane);
  assert.equal(info.get(key('long'))!.overlaps, 2);
  assert.deepEqual(info.get(key('later')), { lane: 0, lanes: 1, overlaps: 0 });
});

test('computeLanes: three-way overlap uses three lanes; identical spans are stable and deterministic', () => {
  const three = computeLanes([seg('a', 0, 100), seg('b', 10, 100), seg('c', 20, 100)]);
  assert.equal(three.info.get(key('a'))!.lanes, 3);
  assert.deepEqual([...three.info.values()].map((v) => v.lane).sort(), [0, 1, 2]);

  const same = [seg('p', 60, 120), seg('q', 60, 120)];
  const r1 = computeLanes(same);
  const r2 = computeLanes([...same].reverse());
  assert.equal(r1.info.get(key('p'))!.lanes, 2);
  assert.equal(r1.bands.length, 1, 'one band for a symmetric overlap, not two');
  assert.equal(r2.bands.length, 1);
  assert.deepEqual(computeLanes([]).bands, []);
});

test('computeLanes: segments of one block on different days/parts do not collide', () => {
  const { info } = computeLanes([seg('n', 1380, 1440, 'start', '2026-04-01'), seg('n', 0, 60, 'end', '2026-04-02')]);
  assert.equal(info.size, 2);
  assert.equal(info.get(key('n', 'start', '2026-04-01'))!.lanes, 1);
});

test('VersionTracker keeps only the newest token and ignores junk', () => {
  const v = new VersionTracker();
  assert.equal(v.get('p'), undefined);
  assert.equal(v.note('p', '3.abc'), true);
  assert.equal(v.note('p', '2.old'), false, 'older tokens never replace newer ones');
  assert.equal(v.note('p', '3.dup'), false);
  assert.equal(v.get('p'), '3.abc');
  assert.equal(v.note('p', '10.xyz'), true, 'compared as numbers, not strings');
  for (const junk of [null, undefined, '', 'nope', '5', '.sig']) assert.equal(v.note('p', junk), false);
  assert.equal(v.get('p'), '10.xyz');
  assert.equal(v.get('other'), undefined, 'per project');
  v.forget('p');
  assert.equal(v.get('p'), undefined);
  assert.equal(tokenNumber('7.sig'), 7);
  assert.equal(tokenNumber('x'), null);
});

test('SerialQueue runs jobs of one key strictly one after another, even after failures', async () => {
  const q = new SerialQueue();
  const log: string[] = [];
  const job = (name: string, ms: number, fail = false) => async () => {
    log.push(`start ${name}`);
    await new Promise((r) => setTimeout(r, ms));
    log.push(`end ${name}`);
    if (fail) throw new Error(name);
    return name;
  };
  const a = q.run('p', job('a', 30));
  const b = q.run('p', job('b', 1, true));
  const c = q.run('p', job('c', 1));
  const other = q.run('q', job('x', 1));
  assert.equal(await a, 'a');
  await assert.rejects(b, /b/);
  assert.equal(await c, 'c');
  await other;
  assert.deepEqual(log.filter((l) => /\s[abc]$/.test(l)), ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  assert.ok(log.indexOf('start x') < log.indexOf('end a'), 'other projects are not blocked');
});

test('Only content writes carry a version precondition', () => {
  const id = 'f81d4fae-7dec-11d0-a765-00a0c91e6bf6';
  const w = (m: string, tail = '') => projectIdForVersionedWrite(m, `/api/projects/${id}${tail}`);
  for (const [m, tail] of [['PATCH', ''], ['DELETE', ''], ['POST', '/blocks'], ['PATCH', '/blocks/b1'], ['DELETE', '/blocks/b1'], ['PUT', '/hotels'], ['DELETE', '/hotels/h1'], ['POST', '/plan'], ['POST', '/versions/v1/restore']]) {
    assert.equal(w(m, tail), id, `${m} ${tail}`);
  }
  for (const [m, tail] of [['GET', ''], ['GET', '/snapshot'], ['POST', '/session'], ['PATCH', '/session/state'], ['POST', '/session/map-snapshot'], ['POST', '/checkpoints'], ['POST', '/versions/v1/branch']]) {
    assert.equal(w(m, tail), null, `${m} ${tail}`);
  }
  assert.equal(projectIdForVersionedWrite('POST', '/api/projects'), null, 'creating a project has nothing to be based on');
  assert.equal(w('POST', '/todos'), null, 'todos carry their own version, never the project token');
  assert.equal(w('PATCH', '/todos/todo_abc'), null);
  assert.equal(w('DELETE', '/todos/todo_abc'), null);
  assert.equal(w('POST', '/todosnot'), id, 'only the /todos path is exempt');
  assert.equal(projectIdForVersionedWrite('POST', '/api/osrm-route'), null);
});
