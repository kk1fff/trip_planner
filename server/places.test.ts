import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('Block places persist in order, are normalised, diffed and survive version restore', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tripcanvas-places-test-'));
  const prev = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;
  const db = await import('./db.js');
  try {
    const proj = db.createProject({ name: 'P', homeTimezone: 'Asia/Tokyo', dates: ['2026-05-14'] });
    const t0 = Date.UTC(2026, 4, 14, 1);
    const blk = db.createBlock({
      projectId: proj.id,
      startUtc: t0,
      endUtc: t0 + 3600_000,
      topic: 'Asakusa',
      lat: 35.71,
      lng: 139.79,
      places: [
        { id: 'a', type: 'restaurant', title: '  Ramen  ', address: 'x', lat: 35.7, lng: 139.8 },
        // @ts-expect-error invalid type must fall back to "other"; bad coords become null
        { id: 'a', type: 'bogus', title: 'Dup id', address: '', lat: 999, lng: 'n/a' },
      ],
    });
    assert.equal(blk.places.length, 2);
    assert.equal(blk.places[0].title, 'Ramen');
    assert.equal(blk.places[1].type, 'other');
    assert.equal(blk.places[1].lat, null);
    assert.notEqual(blk.places[1].id, 'a', 'duplicate ids are re-issued');

    db.ensureBaselineVersion(proj.id);
    const v1 = db.recordProjectVersion(proj.id, { actor: 'user', action: 'test' });

    // reorder via replace, append via addPlaces; omitting both leaves the list untouched
    const reordered = db.updateBlock(blk.id, { places: [blk.places[1], blk.places[0]] })!;
    assert.deepEqual(reordered.places.map((p) => p.id), [blk.places[1].id, 'a']);
    const appended = db.updateBlock(blk.id, {
      addPlaces: [{ id: 'c', type: 'cafe', title: 'Coffee', address: '', lat: null, lng: null }],
    })!;
    assert.equal(appended.places.length, 3);
    assert.equal(db.updateBlock(blk.id, { notes: 'hi' })!.places.length, 3);

    // transitions never carry places
    const tr = db.createBlock({
      projectId: proj.id,
      kind: 'transition',
      startUtc: t0 + 7200_000,
      endUtc: t0 + 9000_000,
      topic: 'T',
      places: [{ id: 'z', type: 'shop', title: 'no', address: '', lat: null, lng: null }],
    });
    assert.deepEqual(tr.places, []);

    // restore brings back the snapshot's places
    const detail = v1 && db.getProjectVersion(proj.id, v1.id);
    assert.ok(detail);
    db.restoreProjectVersion(proj.id, v1!.id, 'user');
    const restored = db.listBlocks(proj.id).find((b) => b.id === blk.id)!;
    assert.deepEqual(restored.places.map((p) => p.id), [blk.places[0].id, blk.places[1].id]);
  } finally {
    db.closeDatabase();
    if (prev === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
