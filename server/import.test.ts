import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { DatabaseSync } from 'node:sqlite';
import { createTestDatabase, testStoreConfig } from './testutil.js';
import { openStore } from './store/index.js';
import { buildLegacySqlite, LEGACY_T0 } from './legacy-fixture.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tripcanvas-import-test-'));
const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

async function withDb<T>(fn: (url: string) => Promise<T>): Promise<T> {
  const tdb = await createTestDatabase();
  try {
    return await fn(tdb.url);
  } finally {
    await tdb.drop();
  }
}

async function counts(url: string) {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const out: Record<string, number> = {};
    for (const t of ['projects', 'blocks', 'day_hotels', 'sessions', 'project_versions', 'project_version_payloads', 'session_map_snapshots', 'legacy_session_keys']) {
      out[t] = (await pool.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n;
    }
    return out;
  } finally {
    await pool.end();
  }
}

test('Import: legacy SQLite is copied into Postgres once, faithfully, without touching the original', async () => {
  const dir = tmp();
  const file = buildLegacySqlite(dir);
  const before = sha(file);
  try {
    await withDb(async (url) => {
      const { store, startup } = await openStore({ config: testStoreConfig(url), sqliteImportDir: dir });
      try {
        assert.equal(startup.import.status, 'imported');
        assert.equal(sha(file), before, 'the legacy file is never modified');

        // projects, blocks (places included), hotels
        const a = (await store.getProject('proj_a'))!;
        assert.deepEqual([a.name, a.description, a.homeTimezone, a.dates], ['Trip A', 'first trip', 'Asia/Tokyo', ['2026-04-01']]);
        assert.equal(a.updatedAt, '2026-02-01T00:00:00.000Z');
        const blocks = await store.listBlocks('proj_a');
        assert.deepEqual(blocks.map((b) => b.id), ['blk_a1', 'blk_a2']);
        assert.equal(blocks[0].startUtc, LEGACY_T0, 'epoch columns come back as JS numbers');
        assert.equal(typeof blocks[0].startUtc, 'number');
        assert.equal(blocks[0].places[0].title, 'Coffee');
        assert.deepEqual([blocks[1].kind, blocks[1].durationText, blocks[1].costEstimate, blocks[1].updatedBy], ['transition', '30 min', '¥210', 'agent']);
        const hotels = await store.listHotels('proj_a');
        assert.equal(hotels[0].name, 'Hotel A');
        assert.equal(hotels[0].instantUtc, Date.UTC(2026, 2, 31, 23, 0));

        // history: existing versions kept, projects without history get a baseline
        const vA = await store.listVersions('proj_a');
        assert.deepEqual(vA.map((v) => v.versionNum), [2, 1]);
        assert.equal(vA[0].checkpointName, 'Milestone');
        assert.deepEqual(vA[0].touchedBlockIds, ['blk_a1']);
        assert.equal((await store.getVersion('proj_a', 'ver_a2'))!.snapshot.blocks[0].topic, 'Senso-ji');
        assert.equal(await store.getCurrentVersion('proj_a'), 2);
        const vB = await store.listVersions('proj_b');
        assert.equal(vB.length, 1, 'baseline version created for a project with no history');
        assert.equal(await store.getCurrentVersion('proj_b'), 1);
        assert.equal((await store.getVersion('proj_b', vB[0].id))!.snapshot.blocks[0].topic, 'Louvre');

        // sessions keep their timezone pin; map snapshot and legacy key come along
        const unpinned = (await store.getSession('sess_a_unpinned'))!;
        assert.equal(unpinned.displayTimezonePinned, false);
        assert.equal(unpinned.displayTimezone, 'Asia/Tokyo');
        assert.deepEqual(unpinned.selectedNodes, ['blk:blk_a1']);
        const pinned = (await store.getSession('sess_a_pinned'))!;
        assert.equal(pinned.displayTimezonePinned, true);
        assert.equal(pinned.displayTimezone, 'Europe/Paris');
        assert.equal((await store.getMapSnapshot('sess_a_unpinned'))!.zoom, 12);
        const claimed = await store.claimLegacySessionKey('sess_old_key');
        assert.equal(claimed?.activeProjectId, 'proj_b');
        assert.equal(await store.claimLegacySessionKey('sess_old_key'), null, 'claimable exactly once');

        // the imported project is writable under the normal rules
        const w = await store.createBlock(
          { baseVersion: 2 }, 'proj_a',
          { startUtc: LEGACY_T0, endUtc: LEGACY_T0 + 900_000, topic: 'New' },
          { actor: 'user', action: 'create_block' }
        );
        assert.equal(w.newVersion, 3);
      } finally {
        await store.close();
      }

      // a second start must not import again, even if the file changed
      const before2 = await counts(url);
      const again = await openStore({ config: testStoreConfig(url), sqliteImportDir: dir });
      try {
        assert.equal(again.startup.import.status, 'already_decided');
        assert.equal((again.startup.import as { earlier?: string }).earlier, 'imported');
      } finally {
        await again.store.close();
      }
      assert.deepEqual(await counts(url), before2);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Import: content that changed without a history entry is recorded as its own version', async () => {
  const dir = tmp();
  const file = buildLegacySqlite(dir);
  try {
    const legacy = new DatabaseSync(file);
    legacy.exec("UPDATE blocks SET topic = 'Edited without history' WHERE id = 'blk_a2'");
    legacy.close();
    await withDb(async (url) => {
      const { store } = await openStore({ config: testStoreConfig(url), sqliteImportDir: dir });
      try {
        const v = await store.listVersions('proj_a');
        assert.deepEqual(v.map((x) => [x.versionNum, x.action]).slice(0, 2), [[3, 'import_sync'], [2, 'create_block']]);
        assert.equal(await store.getCurrentVersion('proj_a'), 3);
        // untouched projects get no extra version
        assert.equal((await store.listVersions('proj_b')).length, 1);
      } finally {
        await store.close();
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Import: no legacy file starts empty without recording a decision; a file that appears later is still imported while the database is empty', async () => {
  const dir = tmp();
  try {
    await withDb(async (url) => {
      const first = await openStore({ config: testStoreConfig(url), sqliteImportDir: dir });
      assert.equal(first.startup.import.status, 'fresh_install');
      await first.store.close();
      const pool = new pg.Pool({ connectionString: url, max: 1 });
      assert.equal((await pool.query("SELECT 1 FROM app_meta WHERE key = 'sqlite_import'")).rowCount, 0, 'no marker for a missing file');
      await pool.end();

      buildLegacySqlite(dir);
      const second = await openStore({ config: testStoreConfig(url), sqliteImportDir: dir });
      try {
        assert.equal(second.startup.import.status, 'imported');
        assert.equal((await counts(url)).projects, 2);
      } finally {
        await second.store.close();
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Import: once the app has data of its own, a legacy file that shows up later is never imported', async () => {
  const dir = tmp();
  try {
    await withDb(async (url) => {
      const first = await openStore({ config: testStoreConfig(url), sqliteImportDir: dir });
      await first.store.createProject({ name: 'Created after a misconfigured start', actor: 'user' });
      await first.store.close();
      buildLegacySqlite(dir);
      const second = await openStore({ config: testStoreConfig(url), sqliteImportDir: dir });
      try {
        assert.equal(second.startup.import.status, 'skipped_nonempty');
        assert.equal((await counts(url)).projects, 1);
      } finally {
        await second.store.close();
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Import: text Postgres cannot store (NUL, lone surrogates) is cleaned instead of aborting the import', async () => {
  const dir = tmp();
  const file = buildLegacySqlite(dir);
  try {
    const legacy = new DatabaseSync(file);
    const bad = JSON.stringify({ addedCount: 0, modifiedCount: 0, removedCount: 0, projectChanges: [{ field: 'notes', before: 'a\u0000b', after: 'x\ud83d' }], blocks: [], hotels: [] });
    legacy.prepare("UPDATE project_versions SET diff_json = ? WHERE id = 'ver_a2'").run(bad);
    legacy.prepare("UPDATE blocks SET notes = ? WHERE id = 'blk_a1'").run('go \ud83d early');
    legacy.close();
    await withDb(async (url) => {
      const { store, startup } = await openStore({ config: testStoreConfig(url), sqliteImportDir: dir });
      try {
        assert.equal(startup.import.status, 'imported');
        const d = (await store.getVersion('proj_a', 'ver_a2'))!.diff.projectChanges[0];
        assert.deepEqual([d.before, d.after], ['ab', 'x\ufffd']);
      } finally {
        await store.close();
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Import: a corrupt legacy file stops startup and leaves nothing behind', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'trip_planner.db'), 'this is not a database');
  try {
    await withDb(async (url) => {
      await assert.rejects(openStore({ config: testStoreConfig(url), sqliteImportDir: dir }));
      assert.equal((await counts(url)).projects, 0);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Import: an unset import dir is a fresh install', async () => {
  await withDb(async (url) => {
    const { store, startup } = await openStore({ config: testStoreConfig(url) });
    assert.equal(startup.import.status, 'fresh_install');
    await store.close();
  });
});

test('Import: skipped (and recorded) when Postgres already holds projects; the file is left alone', async () => {
  const dir = tmp();
  const file = buildLegacySqlite(dir);
  const before = sha(file);
  try {
    await withDb(async (url) => {
      // simulate a database that was used before the import ever ran: marker absent, data present
      const seeded = await openStore({ config: testStoreConfig(url) });
      await seeded.store.createProject({ name: 'Already here', actor: 'user' });
      const pool = new pg.Pool({ connectionString: url, max: 1 });
      await pool.query("DELETE FROM app_meta WHERE key = 'sqlite_import'");
      await pool.end();
      await seeded.store.close();

      const { store, startup } = await openStore({ config: testStoreConfig(url), sqliteImportDir: dir });
      try {
        assert.equal(startup.import.status, 'skipped_nonempty');
        assert.equal((await counts(url)).projects, 1, 'nothing was imported');
        assert.equal(await store.getProject('proj_a'), null);
        assert.equal(sha(file), before);
      } finally {
        await store.close();
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Import: a failed import rolls back completely and can be retried after the data is fixed', async () => {
  const dir = tmp();
  const file = buildLegacySqlite(dir);
  try {
    const legacy = new DatabaseSync(file);
    legacy.exec("UPDATE project_versions SET diff_json = '{not json' WHERE id = 'ver_a2'");
    legacy.close();

    await withDb(async (url) => {
      await assert.rejects(openStore({ config: testStoreConfig(url), sqliteImportDir: dir }), /not valid JSON/);
      const c = await counts(url);
      assert.equal(c.projects + c.blocks + c.project_versions + c.sessions, 0, 'nothing partially imported');
      const pool = new pg.Pool({ connectionString: url, max: 1 });
      assert.equal((await pool.query("SELECT 1 FROM app_meta WHERE key = 'sqlite_import'")).rowCount, 0, 'no marker, so the next start retries');
      await pool.end();

      const fix = new DatabaseSync(file);
      fix.exec("UPDATE project_versions SET diff_json = '{\"addedCount\":0,\"modifiedCount\":0,\"removedCount\":0,\"projectChanges\":[],\"blocks\":[],\"hotels\":[]}' WHERE id = 'ver_a2'");
      fix.close();
      const { store, startup } = await openStore({ config: testStoreConfig(url), sqliteImportDir: dir });
      try {
        assert.equal(startup.import.status, 'imported');
        assert.equal((await store.listBlocks('proj_a')).length, 2);
      } finally {
        await store.close();
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Import: a database from before the project-first release is refused with instructions', async () => {
  const dir = tmp();
  try {
    const old = new DatabaseSync(path.join(dir, 'trip_planner.db'));
    old.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        home_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo', dates_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    `);
    old.close();
    await withDb(async (url) => {
      await assert.rejects(openStore({ config: testStoreConfig(url), sqliteImportDir: dir }), /predates the project-first schema/);
      assert.equal((await counts(url)).projects, 0);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

