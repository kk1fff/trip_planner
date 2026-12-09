import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addDaysIso,
  assertIsoDate,
  buildGoogleMapsDirectionsUrl,
  buildGoogleMapsPlaceUrl,
  mapsPlaceQuery,
  endpointMapsQuery,
  hotelPlace,
  diffDaysIso,
  formatMinutes,
  formatNiceDate,
  getTimezoneOffsetMinutes,
  isValidTimezone,
  normalizeTimezone,
  parseTimeToMinutes,
  utcMsToZonedParts,
  zonedLocalToUtcMs,
} from './timezone.js';
import { MAX_PLACES_PER_BLOCK, normalizePlaces, parsePlacesJson } from './places.js';

test('time parsing and formatting edge cases', () => {
  assert.equal(parseTimeToMinutes('00:00'), 0);
  assert.equal(parseTimeToMinutes('9:05'), 545);
  assert.equal(parseTimeToMinutes('24:00'), 1440);
  assert.equal(parseTimeToMinutes(90), 90);
  assert.equal(parseTimeToMinutes(5000), 1440, 'numbers clamp');
  assert.equal(parseTimeToMinutes(-5), 0);
  for (const bad of ['24:01', '12:60', '1200', 'noon', '', '12:5', '-1:00']) {
    assert.throws(() => parseTimeToMinutes(bad), Error, bad);
  }
  assert.equal(formatMinutes(0), '00:00');
  assert.equal(formatMinutes(1440), '24:00');
  assert.equal(formatMinutes(1441), '00:01', 'wraps');
  assert.equal(formatMinutes(-60), '23:00');
  assert.equal(formatMinutes(125.6), '02:06', 'rounds');
});

test('ISO date helpers', () => {
  assert.doesNotThrow(() => assertIsoDate('2028-02-29'));
  for (const bad of ['2026-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '26-04-01', '2026/04/01', '']) {
    assert.throws(() => assertIsoDate(bad), Error, bad);
  }
  assert.equal(addDaysIso('2026-12-31', 1), '2027-01-01');
  assert.equal(addDaysIso('2026-03-01', -1), '2026-02-28');
  assert.equal(addDaysIso('2028-02-28', 1), '2028-02-29');
  assert.equal(diffDaysIso('2026-04-01', '2026-04-04'), 3);
  assert.equal(diffDaysIso('2026-04-04', '2026-04-01'), -3);
  assert.equal(diffDaysIso('2026-03-28', '2026-03-30'), 2, 'unaffected by DST');
  assert.equal(formatNiceDate('2026-04-01'), 'Wed, Apr 1');
  assert.equal(formatNiceDate('garbage'), 'garbage');
  assert.equal(formatNiceDate(''), 'No date');
});

test('timezone validation and fallback', () => {
  assert.equal(isValidTimezone('Asia/Tokyo'), true);
  assert.equal(isValidTimezone('Mars/Olympus'), false);
  assert.equal(isValidTimezone(''), false);
  assert.equal(normalizeTimezone('Europe/Paris'), 'Europe/Paris');
  assert.equal(normalizeTimezone('Nope/Nope'), 'Asia/Tokyo');
  assert.equal(normalizeTimezone(undefined, 'Europe/Paris'), 'Europe/Paris');
  assert.equal(normalizeTimezone(null, 'Also/Bad'), 'UTC');
});

test('DST: spring-forward gap and fall-back overlap round-trip sanely', () => {
  // New York 2026: DST starts Mar 8 (02:00 -> 03:00) and ends Nov 1 (02:00 -> 01:00)
  assert.equal(getTimezoneOffsetMinutes('America/New_York', Date.UTC(2026, 0, 15)), -300);
  assert.equal(getTimezoneOffsetMinutes('America/New_York', Date.UTC(2026, 6, 15)), -240);

  const noon = zonedLocalToUtcMs('2026-03-08', 12 * 60, 'America/New_York');
  assert.equal(noon, Date.UTC(2026, 2, 8, 16, 0), 'after the gap: EDT (UTC-4)');
  const early = zonedLocalToUtcMs('2026-03-08', 60, 'America/New_York');
  assert.equal(early, Date.UTC(2026, 2, 8, 6, 0), 'before the gap: EST (UTC-5)');

  // a local time inside the nonexistent hour resolves to a real instant that is not before 01:00 EST nor after 03:00 EDT
  const gap = zonedLocalToUtcMs('2026-03-08', 150, 'America/New_York');
  assert.ok(gap >= Date.UTC(2026, 2, 8, 6, 30) && gap <= Date.UTC(2026, 2, 8, 7, 30), `gap instant ${new Date(gap).toISOString()}`);

  // the 24h day on Mar 8 has only 23 real hours
  const dayLen = zonedLocalToUtcMs('2026-03-09', 0, 'America/New_York') - zonedLocalToUtcMs('2026-03-08', 0, 'America/New_York');
  assert.equal(dayLen, 23 * 3600_000);
  const fallLen = zonedLocalToUtcMs('2026-11-02', 0, 'America/New_York') - zonedLocalToUtcMs('2026-11-01', 0, 'America/New_York');
  assert.equal(fallLen, 25 * 3600_000);

  // ambiguous 01:30 on Nov 1 maps to one of the two real instants and round-trips to 01:30 local
  const amb = zonedLocalToUtcMs('2026-11-01', 90, 'America/New_York');
  const parts = utcMsToZonedParts(amb, 'America/New_York');
  assert.equal(parts.dateStr, '2026-11-01');
});

test('half-hour, negative and date-line offsets', () => {
  assert.equal(getTimezoneOffsetMinutes('Asia/Kolkata', Date.UTC(2026, 0, 1)), 330);
  assert.equal(getTimezoneOffsetMinutes('Asia/Kathmandu', Date.UTC(2026, 0, 1)), 345);
  assert.equal(getTimezoneOffsetMinutes('Pacific/Kiritimati', Date.UTC(2026, 0, 1)), 840);
  assert.equal(zonedLocalToUtcMs('2026-04-01', 0, 'Asia/Kolkata'), Date.UTC(2026, 2, 31, 18, 30));
  // the same instant is on different calendar dates either side of the date line
  const t = Date.UTC(2026, 3, 1, 12, 0);
  assert.equal(utcMsToZonedParts(t, 'Pacific/Kiritimati').dateStr, '2026-04-02');
  assert.equal(utcMsToZonedParts(Date.UTC(2026, 3, 1, 5, 0), 'Pacific/Pago_Pago').dateStr, '2026-03-31');
});

test('Google Maps URL builders encode their inputs', () => {
  const u = new URL(buildGoogleMapsDirectionsUrl({ origin: 'Tokyo Station', destination: 'Café & Bar, Ginza', waypoints: ['A|B', 'C'], mode: 'walking' }));
  assert.equal(u.origin + u.pathname, 'https://www.google.com/maps/dir/');
  assert.equal(u.searchParams.get('api'), '1');
  assert.equal(u.searchParams.get('origin'), 'Tokyo Station');
  assert.equal(u.searchParams.get('destination'), 'Café & Bar, Ginza');
  assert.equal(u.searchParams.get('waypoints'), 'A|B|C');
  assert.equal(u.searchParams.get('travelmode'), 'walking');
  const noWp = new URL(buildGoogleMapsDirectionsUrl({ origin: 'a', destination: 'b' }));
  assert.equal(noWp.searchParams.has('waypoints'), false);
  assert.equal(noWp.searchParams.get('travelmode'), 'transit', 'default mode');
  assert.equal(new URL(buildGoogleMapsPlaceUrl('Senso-ji & friends')).searchParams.get('query'), 'Senso-ji & friends');
});

test('normalizePlaces: coercion, limits and sanitising', () => {
  assert.deepEqual(normalizePlaces(undefined), []);
  assert.deepEqual(normalizePlaces('nope'), []);
  assert.deepEqual(normalizePlaces({}), []);
  assert.deepEqual(normalizePlaces([null, 5, 'x', []].slice(0, 3)), []);

  const [p] = normalizePlaces([{ id: ' keep ', type: 'cafe', title: '  Tea  ', address: ' a ', lat: '35.5', lng: '139.5' }]);
  assert.deepEqual(p, { id: 'keep', type: 'cafe', title: 'Tea', address: 'a', lat: 35.5, lng: 139.5 });

  const [bad] = normalizePlaces([{ title: 5, type: 'spaceport', lat: 91, lng: -181 }]);
  assert.equal(bad.type, 'other');
  assert.equal(bad.title, '');
  assert.equal(bad.lat, null, 'out-of-range latitude dropped');
  assert.equal(bad.lng, null, 'out-of-range longitude dropped');
  assert.match(bad.id, /^pl_/);
  const edge = normalizePlaces([{ lat: 90, lng: -180 }, { lat: '', lng: null }, { lat: 'abc', lng: NaN }]);
  assert.deepEqual(edge.map((e) => [e.lat, e.lng]), [[90, -180], [null, null], [null, null]]);

  const long = normalizePlaces([{ id: 'x'.repeat(100), title: 't'.repeat(500), address: 'a'.repeat(500) }])[0];
  assert.equal(long.id.length, 64);
  assert.equal(long.title.length, 200);
  assert.equal(long.address.length, 300);

  const dup = normalizePlaces([{ id: 'a' }, { id: 'a' }, { id: 'a' }]);
  assert.equal(new Set(dup.map((d) => d.id)).size, 3);
  assert.equal(dup[0].id, 'a');

  const many = normalizePlaces(Array.from({ length: MAX_PLACES_PER_BLOCK + 20 }, (_, i) => ({ id: `p${i}` })));
  assert.equal(many.length, MAX_PLACES_PER_BLOCK);
  assert.equal(many[0].id, 'p0');
});

test('parsePlacesJson tolerates corrupt storage', () => {
  assert.deepEqual(parsePlacesJson(undefined), []);
  assert.deepEqual(parsePlacesJson(''), []);
  assert.deepEqual(parsePlacesJson('{not json'), []);
  assert.deepEqual(parsePlacesJson('"string"'), []);
  assert.equal(parsePlacesJson(JSON.stringify([{ id: 'z', title: 'Z' }]))[0].id, 'z');
});

test('mapsPlaceQuery: place + address only (never a title); coordinates only when neither', () => {
  assert.equal(mapsPlaceQuery({ location: 'Azabudai Hills', address: '1-3-1 Azabudai, Minato-ku, Tokyo 106-0041, Japan' }), 'Azabudai Hills, 1-3-1 Azabudai, Minato-ku, Tokyo 106-0041, Japan');
  assert.equal(mapsPlaceQuery({ location: 'Azabudai Hills' }), 'Azabudai Hills');
  assert.equal(mapsPlaceQuery({ address: ' 1-3-1 Azabudai ' }), '1-3-1 Azabudai');
  assert.equal(mapsPlaceQuery({ location: 'Same', address: 'Same' }), 'Same');
  assert.equal(mapsPlaceQuery({ location: '', address: '', lat: 35.1, lng: 139.2 }), '35.1,139.2');
  assert.equal(mapsPlaceQuery({ lat: 0, lng: 0 }), '0,0');
  assert.equal(mapsPlaceQuery({ lat: NaN, lng: 1 }), '');
  assert.equal(mapsPlaceQuery({ topic: 'Title only', location: '', address: null } as never), '');
});

test('endpointMapsQuery: a transition endpoint never leaks the stop title', () => {
  const ep = { label: 'Tokyo Skytree', location: 'Tokyo Skytree', place: '', address: '1-1-2 Oshiage', lat: 1, lng: 2 };
  assert.equal(endpointMapsQuery(ep), '1-1-2 Oshiage');
  assert.equal(endpointMapsQuery({ ...ep, place: 'Skytree Town' }), 'Skytree Town, 1-1-2 Oshiage');
  assert.equal(endpointMapsQuery({ ...ep, address: '' }), '1,2');
});

test('hotelPlace: a Place equal to the hotel name is the save-time default, not a place', () => {
  assert.equal(hotelPlace({ name: 'Hotel Gracery', location: 'Hotel Gracery' }), '');
  assert.equal(hotelPlace({ name: 'Hotel Gracery', location: ' Hotel Gracery ' }), '');
  assert.equal(hotelPlace({ name: 'Hotel Gracery', location: 'Shinjuku Toho Building' }), 'Shinjuku Toho Building');
  assert.equal(hotelPlace({ name: 'Hotel Gracery', location: '' }), '');
  assert.equal(hotelPlace({ name: 'Hotel Gracery' }), '');
});
