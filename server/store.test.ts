import test from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb, UNCONDITIONAL, type TestDb } from './testutil.js';
import { ConflictError, NotFoundError, type Precondition } from './store/index.js';

const T0 = Date.UTC(2026, 3, 1, 1, 0);
const H = 3600_000;
const meta = { actor: 'user' as const, action: 'test' };
const base = (n: number): Precondition => ({ baseVersion: n });

async function withDb(fn: (db: TestDb) => Promise<void>) {
  const db = await openTestDb();
  try {
    await fn(db);
  } finally {
    await db.close();
  }
}

const newBlock = (topic: string, i = 0) => ({ startUtc: T0 + i * H, endUtc: T0 + (i + 1) * H, topic });

test('Store: every write bumps current_version by one and appends exactly one contiguous history row', async () => {
  await withDb(async (db) => {
    const { store } = db;
    const p = await store.createProject({ name: 'T', actor: 'user' });
    assert.equal(await store.getCurrentVersion(p.id), 1, 'a new project starts at version 1 (its baseline)');

    const b = await store.createBlock(base(1), p.id, newBlock('A'), meta);
    assert.equal(b.newVersion, 2);
    const u = await store.updateBlock(base(2), b.block.id, { topic: 'A2' }, meta);
    assert.equal(u!.newVersion, 3);
    const h = await store.upsertDayHotel(base(3), p.id, { slot: 'start', localDate: '2026-04-01', name: 'H' }, meta);
    assert.equal(h.newVersion, 4);
    const pr = await store.updateProject(base(4), p.id, { name: 'T2' }, meta);
    assert.equal(pr.newVersion, 5);
    const d = await store.deleteBlock(base(5), b.block.id, meta);
    assert.equal(d!.newVersion, 6);
    const dh = await store.deleteDayHotel(base(6), h.hotel.id, meta);
    assert.equal(dh!.newVersion, 7);

    assert.equal(await store.getCurrentVersion(p.id), 7);
    const rows = (await db.sql('SELECT version_num FROM project_versions WHERE project_id = $1 ORDER BY version_num', [p.id])).rows;
    assert.deepEqual(rows.map((r) => r.version_num), [1, 2, 3, 4, 5, 6, 7]);
    // heavy payloads live in their own table, one per history row
    const payloads = (await db.sql('SELECT count(*)::int AS n FROM project_version_payloads pl JOIN project_versions v ON v.id = pl.version_id WHERE v.project_id = $1', [p.id])).rows[0].n;
    assert.equal(payloads, 7);
  });
});

test('Store: a stale base is refused with the current version, and nothing is written', async () => {
  await withDb(async (db) => {
    const { store } = db;
    const p = await store.createProject({ name: 'T', actor: 'user' });
    const b = await store.createBlock(base(1), p.id, newBlock('A'), meta);
    await store.updateBlock(base(2), b.block.id, { topic: 'A2' }, meta); // now at 3

    // same block edited from an older base: overlaps, so it conflicts
    await assert.rejects(
      () => store.updateBlock(base(2), b.block.id, { topic: 'lost update' }, meta),
      (err: unknown) => err instanceof ConflictError && err.currentVersion === 3
    );
    // a base from the future or nonsense is refused too
    for (const bad of [99, -1, 1.5, Number.NaN]) {
      await assert.rejects(() => store.updateBlock(base(bad), b.block.id, { topic: 'x' }, meta), ConflictError, `base ${bad}`);
    }
    assert.equal((await store.getBlock(b.block.id))!.topic, 'A2');
    assert.equal(await store.getCurrentVersion(p.id), 3);
    assert.equal((await db.sql('SELECT count(*)::int AS n FROM project_versions WHERE project_id = $1', [p.id])).rows[0].n, 3);
  });
});

test('Store: edits to different things rebase; overlapping or bulk edits conflict', async () => {
  await withDb(async (db) => {
    const { store } = db;
    const p = await store.createProject({ name: 'T', actor: 'user' });
    const a = await store.createBlock(base(1), p.id, newBlock('A', 0), meta); // v2
    const b = await store.createBlock(base(2), p.id, newBlock('B', 2), meta); // v3

    // user edits A (v4); an agent that last read v3 edits B: different block, so it applies
    await store.updateBlock(base(3), a.block.id, { topic: 'A edited' }, meta);
    const rebased = await store.updateBlock(base(3), b.block.id, { topic: 'B edited' }, meta);
    assert.equal(rebased!.newVersion, 5);

    // creating a new block from an old base also applies
    const c = await store.createBlock(base(3), p.id, newBlock('C', 4), meta);
    assert.equal(c.newVersion, 6);

    // project-level edit from an old base: nobody touched the project row's content, so it applies
    const pr = await store.updateProject(base(3), p.id, { description: 'd' }, meta);
    assert.equal(pr.newVersion, 7);
    // a second one from the same old base now overlaps
    await assert.rejects(() => store.updateProject(base(3), p.id, { description: 'e' }, meta), ConflictError);

    // a bulk replace from an old base never rebases...
    await assert.rejects(() => store.replacePlan(base(6), p.id, { blocks: [newBlock('X')], clearExisting: true }), ConflictError);
    // ...and once one has happened, every older base conflicts, even on untouched blocks
    await store.replacePlan(base(7), p.id, { blocks: [newBlock('Y')], clearExisting: false });
    await assert.rejects(() => store.createBlock(base(7), p.id, newBlock('Z', 6), meta), ConflictError);
  });
});

test('Store: concurrent writers on one block: exactly one wins, the rest conflict, history stays contiguous', async () => {
  await withDb(async (db) => {
    const { store } = db;
    const p = await store.createProject({ name: 'T', actor: 'user' });
    const b = await store.createBlock(base(1), p.id, newBlock('A'), meta); // v2

    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => store.updateBlock(base(2), b.block.id, { topic: `writer ${i}` }, meta))
    );
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(won.length, 1);
    assert.equal(lost.length, 7);
    assert.ok(lost.every((r) => r.reason instanceof ConflictError));
    assert.equal(await store.getCurrentVersion(p.id), 3);
  });
});

test('Store: concurrent writers on different blocks all land, each exactly once, in a gap-free sequence', async () => {
  await withDb(async (db) => {
    const { store } = db;
    const p = await store.createProject({ name: 'T', actor: 'user' });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => store.createBlock(base(1), p.id, newBlock(`B${i}`, i), meta))
    );
    assert.equal(new Set(results.map((r) => r.newVersion)).size, 12, 'every write got its own version');
    assert.equal(await store.getCurrentVersion(p.id), 13);
    assert.equal((await store.listBlocks(p.id)).length, 12);
    const rows = (await db.sql('SELECT version_num FROM project_versions WHERE project_id = $1 ORDER BY version_num', [p.id])).rows;
    assert.deepEqual(rows.map((r) => r.version_num), Array.from({ length: 13 }, (_, i) => i + 1));
  });
});

test('Store: a write that fails validation leaves no trace (no version, no history, no rows)', async () => {
  await withDb(async (db) => {
    const { store } = db;
    const p = await store.createProject({ name: 'T', actor: 'user' });
    await assert.rejects(() => store.createBlock(base(1), p.id, { startUtc: T0, endUtc: T0 + H, topic: 'x', lat: 999 }, meta));
    await assert.rejects(() => store.createBlock(base(1), 'no-such-project', newBlock('x'), meta), NotFoundError);
    assert.equal(await store.getCurrentVersion(p.id), 1);
    assert.equal((await store.listBlocks(p.id)).length, 0);
    assert.equal((await store.listVersions(p.id)).length, 1);
  });
});

test('Store: unconditional writes skip the check but are recorded with their reason', async () => {
  await withDb(async (db) => {
    const { store } = db;
    const p = await store.createProject({ name: 'T', actor: 'user' });
    await store.createBlock(base(1), p.id, newBlock('A'), meta);
    const w = await store.createBlock({ unconditional: true, reason: 'maintenance script' }, p.id, newBlock('B', 2), meta);
    assert.equal(w.newVersion, 3);
    const row = (await db.sql('SELECT base_version, data FROM project_versions WHERE project_id = $1 AND version_num = 3', [p.id])).rows[0];
    assert.equal(row.base_version, null);
    assert.equal(row.data.unconditionalReason, 'maintenance script');
  });
});

test('Store: every project-content write method refuses to run without a precondition', async () => {
  await withDb(async (db) => {
    const { store } = db;
    const p = await store.createProject({ name: 'T', actor: 'user' });
    const b = await db.createBlock({ projectId: p.id, ...newBlock('A') });
    const h = await db.upsertDayHotel({ projectId: p.id, slot: 'start', localDate: '2026-04-01', name: 'H' });
    const v = (await store.listVersions(p.id))[0];
    const none = undefined as unknown as Precondition;
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['updateProject', () => store.updateProject(none, p.id, { name: 'x' }, meta)],
      ['deleteProject', () => store.deleteProject(none, p.id)],
      ['createBlock', () => store.createBlock(none, p.id, newBlock('x'), meta)],
      ['updateBlock', () => store.updateBlock(none, b.id, { topic: 'x' }, meta)],
      ['deleteBlock', () => store.deleteBlock(none, b.id, meta)],
      ['upsertDayHotel', () => store.upsertDayHotel(none, p.id, { slot: 'end', localDate: '2026-04-01', name: 'x' }, meta)],
      ['deleteDayHotel', () => store.deleteDayHotel(none, h.id, meta)],
      ['replacePlan', () => store.replacePlan(none, p.id, { blocks: [] })],
      ['restoreVersion', () => store.restoreVersion(none, p.id, v.id, { actor: 'user', action: 'restore_version' })],
    ];
    const before = await store.getCurrentVersion(p.id);
    for (const [name, call] of calls) await assert.rejects(call, () => true, name);
    assert.equal(await store.getCurrentVersion(p.id), before, 'none of them wrote anything');
    assert.ok(await store.getProject(p.id), 'and the project is still there');
  });
});

test('Store: restore appends a version equal to the target; deleting a project removes its history', async () => {
  await withDb(async (db) => {
    const { store } = db;
    const p = await store.createProject({ name: 'T', actor: 'user' });
    const a = await store.createBlock(base(1), p.id, newBlock('A'), meta); // v2
    const target = (await store.listVersions(p.id))[0];
    await store.deleteBlock(base(2), a.block.id, meta); // v3
    const r = await store.restoreVersion(base(3), p.id, target.id, { actor: 'user', action: 'restore_version' });
    assert.equal(r.newVersion, 4);
    assert.equal((await store.listBlocks(p.id)).map((x) => x.topic).join(), 'A');
    assert.equal((await store.listVersions(p.id)).length, 4, 'history is append-only');

    assert.equal(await store.deleteProject(base(4), p.id), true);
    assert.equal((await db.sql('SELECT count(*)::int AS n FROM project_versions WHERE project_id = $1', [p.id])).rows[0].n, 0);
    assert.equal((await db.sql('SELECT count(*)::int AS n FROM project_version_payloads')).rows[0].n, 0, 'payloads cascade with their versions');
    assert.equal(await store.deleteProject(UNCONDITIONAL, p.id), false);
  });
});

test('Store: BIGINT epoch columns and ISO timestamps round-trip as plain JS values', async () => {
  await withDb(async (db) => {
    const big = Date.UTC(2099, 0, 1);
    const p = await db.createProject({ name: 'T' });
    const b = await db.createBlock({ projectId: p.id, startUtc: big, endUtc: big + H, topic: 'far future' });
    const got = (await db.getBlock(b.id))!;
    assert.equal(got.startUtc, big);
    assert.equal(typeof got.startUtc, 'number');
    assert.match(got.createdAt, /^\d{4}-\d\d-\d\dT/);
  });
});

test('Store: health reports ok and the server version', async () => {
  await withDb(async (db) => {
    const h = await db.store.health();
    assert.equal(h.reachable, true);
    assert.ok(h.schemaVersion >= 1);
    assert.match(h.serverVersion, /^17/);
  });
});

test('Store: a checkpoint name can be set and cleared', async () => {
  await withDb(async (db) => {
    const p = await db.store.createProject({ name: 'T', actor: 'user' });
    const named = await db.store.saveCheckpoint(p.id, { checkpointName: 'Before cleanup' });
    assert.equal(named.checkpointName, 'Before cleanup');
    const cleared = await db.store.saveCheckpoint(p.id, { checkpointName: '  ', versionId: named.id });
    assert.equal(cleared.checkpointName, null);
    assert.equal((await db.store.listVersions(p.id, { checkpointsOnly: true })).length, 0);
  });
});

test('Store: text Postgres cannot hold (NUL, lone surrogates, emoji at a truncation point) never blocks a save', async () => {
  await withDb(async (db) => {
    const p = await db.store.createProject({ name: 'T', actor: 'user' });
    const notes = `${'x'.repeat(88)}😀😀 tail \u0000 \ud83d`;
    const b = await db.store.createBlock({ baseVersion: 1 }, p.id, { ...newBlock('emoji'), notes, address: `${'日'.repeat(58)}🗼🗼` }, meta);
    const u = await db.store.updateBlock({ baseVersion: b.newVersion }, b.block.id, { notes: `${notes} more` }, meta);
    assert.equal(u!.newVersion, 3);
    assert.ok(!(await db.store.getBlock(b.block.id))!.notes.includes('\u0000'));
  });
});
