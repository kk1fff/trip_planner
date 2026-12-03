import test from 'node:test';
import assert from 'node:assert/strict';
import {
  projectBlockSegments,
  projectHotel,
  resolveTransitionEndpoints,
  utcMsToZonedParts,
  zonedLocalToUtcMs,
} from '../shared/timezone.js';
import type { DayHotel, Project, TripBlock } from '../shared/types.js';

test('IANA timezone conversion and midnight block splitting', () => {
  // 2026-05-14 09:00 Asia/Tokyo (UTC+9) = 2026-05-14T00:00:00Z = 2026-05-13 17:00 America/Los_Angeles (PDT UTC-7)
  const startUtc = zonedLocalToUtcMs('2026-05-14', 9 * 60, 'Asia/Tokyo');
  const endUtc = zonedLocalToUtcMs('2026-05-14', 18 * 60, 'Asia/Tokyo'); // 2026-05-14 02:00 PDT!

  const tokyoParts = utcMsToZonedParts(startUtc, 'Asia/Tokyo');
  assert.equal(tokyoParts.dateStr, '2026-05-14');
  assert.equal(tokyoParts.minutes, 9 * 60);

  const laStart = utcMsToZonedParts(startUtc, 'America/Los_Angeles');
  assert.equal(laStart.dateStr, '2026-05-13');
  assert.equal(laStart.minutes, 17 * 60);

  const block: TripBlock = {
    id: 'blk_test',
    projectId: 'proj_1',
    kind: 'activity',
    startUtc,
    endUtc,
    topic: 'Full Day Tour',
    location: 'Tokyo',
    address: '',
    lat: 35.68,
    lng: 139.76,
    category: 'sightseeing',
    travelMode: 'transit',
    durationText: '',
    costEstimate: '',
    notes: '',
    updatedBy: 'user',
    createdAt: '',
    updatedAt: '',
  };

  // In Tokyo, 1 single segment on May 14
  const tokyoSegs = projectBlockSegments(block, 'Asia/Tokyo');
  assert.equal(tokyoSegs.length, 1);
  assert.equal(tokyoSegs[0].dateStr, '2026-05-14');
  assert.equal(tokyoSegs[0].part, 'single');

  // In Los Angeles (17:00 May 13 -> 02:00 May 14), splits cleanly into 2 segments!
  const laSegs = projectBlockSegments(block, 'America/Los_Angeles');
  assert.equal(laSegs.length, 2);
  assert.equal(laSegs[0].dateStr, '2026-05-13');
  assert.equal(laSegs[0].startMin, 17 * 60);
  assert.equal(laSegs[0].endMin, 1440);
  assert.equal(laSegs[0].part, 'start');
  assert.equal(laSegs[1].dateStr, '2026-05-14');
  assert.equal(laSegs[1].startMin, 0);
  assert.equal(laSegs[1].endMin, 2 * 60);
  assert.equal(laSegs[1].part, 'cont');
});

test('Hotel timezone boundary policies (follow-tz vs pin-local)', () => {
  const departUtc = zonedLocalToUtcMs('2026-05-14', 8 * 60 + 30, 'Asia/Tokyo');
  const hotel: DayHotel = {
    id: 'htl_1',
    projectId: 'proj_1',
    slot: 'start',
    localDate: '2026-05-14',
    localTimezone: 'Asia/Tokyo',
    localTime: '08:30',
    instantUtc: departUtc,
    name: 'Shinjuku Granbell',
    location: 'Shinjuku, Tokyo',
    address: '',
    lat: 35.695,
    lng: 139.704,
    notes: '',
    updatedAt: '',
  };

  const shifted = projectHotel(hotel, 'America/Los_Angeles', 'follow-tz');
  assert.equal(shifted.displayDate, '2026-05-13');
  assert.match(shifted.displayTime, /16:30/);

  const pinned = projectHotel(hotel, 'America/Los_Angeles', 'pin-local');
  assert.equal(pinned.displayDate, '2026-05-14');
  assert.match(pinned.displayTime, /08:30/);
});

test('Transition block automatically pulls From and To from adjacent blocks and day hotels', () => {
  const project: Project = {
    id: 'proj_1',
    sessionId: 'sess_test',
    name: 'Tokyo',
    description: '',
    homeTimezone: 'Asia/Tokyo',
    dates: ['2026-05-14'],
    createdAt: '',
    updatedAt: '',
  };

  const startHotel: DayHotel = {
    id: 'htl_start',
    projectId: 'proj_1',
    slot: 'start',
    localDate: '2026-05-14',
    localTimezone: 'Asia/Tokyo',
    localTime: '08:30',
    instantUtc: zonedLocalToUtcMs('2026-05-14', 510, 'Asia/Tokyo'),
    name: 'Morning Hotel',
    location: 'Shinjuku',
    address: '',
    lat: 35.69,
    lng: 139.7,
    notes: '',
    updatedAt: '',
  };

  const act1: TripBlock = {
    id: 'blk_1',
    projectId: 'proj_1',
    kind: 'activity',
    startUtc: zonedLocalToUtcMs('2026-05-14', 570, 'Asia/Tokyo'),
    endUtc: zonedLocalToUtcMs('2026-05-14', 690, 'Asia/Tokyo'),
    topic: 'Senso-ji',
    location: 'Asakusa',
    address: '',
    lat: 35.7148,
    lng: 139.7967,
    category: 'sightseeing',
    travelMode: 'transit',
    durationText: '',
    costEstimate: '',
    notes: '',
    updatedBy: 'user',
    createdAt: '',
    updatedAt: '',
  };

  const act2: TripBlock = {
    ...act1,
    id: 'blk_2',
    startUtc: zonedLocalToUtcMs('2026-05-14', 750, 'Asia/Tokyo'),
    endUtc: zonedLocalToUtcMs('2026-05-14', 870, 'Asia/Tokyo'),
    topic: 'Tsukiji Market',
    location: 'Tsukiji',
  };

  const trMorning: TripBlock = {
    ...act1,
    id: 'tr_morning',
    kind: 'transition',
    startUtc: zonedLocalToUtcMs('2026-05-14', 525, 'Asia/Tokyo'),
    endUtc: zonedLocalToUtcMs('2026-05-14', 570, 'Asia/Tokyo'),
    topic: 'Hotel to Senso-ji',
  };

  const trMidday: TripBlock = {
    ...act1,
    id: 'tr_midday',
    kind: 'transition',
    startUtc: zonedLocalToUtcMs('2026-05-14', 690, 'Asia/Tokyo'),
    endUtc: zonedLocalToUtcMs('2026-05-14', 750, 'Asia/Tokyo'),
    topic: 'Senso-ji to Tsukiji',
  };

  const morningEnds = resolveTransitionEndpoints(
    project,
    [act1, act2, trMorning, trMidday],
    [startHotel],
    trMorning
  );
  assert.equal(morningEnds.from.label, 'Morning Hotel');
  assert.equal(morningEnds.from.source, 'Day Start Hotel');
  assert.equal(morningEnds.to.label, 'Senso-ji');
  assert.equal(morningEnds.to.source, 'Next Block');

  const middayEnds = resolveTransitionEndpoints(
    project,
    [act1, act2, trMorning, trMidday],
    [startHotel],
    trMidday
  );
  assert.equal(middayEnds.from.label, 'Senso-ji');
  assert.equal(middayEnds.from.source, 'Previous Block');
  assert.equal(middayEnds.to.label, 'Tsukiji Market');
  assert.equal(middayEnds.to.source, 'Next Block');
});
