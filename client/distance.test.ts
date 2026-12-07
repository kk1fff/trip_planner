import test from 'node:test';
import assert from 'node:assert/strict';
import { formatDistance, haversineMeters } from './distance.js';

test('haversine: Ueno Park to Senso-ji is about 2 km', () => {
  const m = haversineMeters([35.7156, 139.7745], [35.7148, 139.7967]);
  assert.ok(m > 1900 && m < 2100, String(m));
});

test('haversine: same point is zero', () => {
  assert.equal(haversineMeters([10, 20], [10, 20]), 0);
});

test('formatDistance metric', () => {
  assert.equal(formatDistance(432, 'metric'), '430 m');
  assert.equal(formatDistance(2040, 'metric'), '2.0 km');
  assert.equal(formatDistance(12400, 'metric'), '12 km');
});

test('formatDistance imperial', () => {
  assert.equal(formatDistance(100, 'imperial'), '330 ft');
  assert.equal(formatDistance(1609.344, 'imperial'), '1.0 mi');
  assert.equal(formatDistance(20000, 'imperial'), '12 mi');
});

test('formatDistance rolls over at unit boundaries', () => {
  assert.equal(formatDistance(997, 'metric'), '1.0 km');
  assert.equal(formatDistance(9970, 'metric'), '10 km');
  assert.equal(formatDistance(304, 'imperial'), '0.2 mi');
  assert.equal(formatDistance(1000, 'imperial'), '0.6 mi');
});
