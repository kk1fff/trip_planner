import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

test('Legacy session-owns-projects DB migrates to project-first; old session URLs are claimable exactly once', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tripcanvas-migration-test-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;

  // Build a database in the OLD shape
  const legacy = new DatabaseSync(path.join(tmpDir, 'trip_planner.db'));
  legacy.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY, active_project_id TEXT,
      display_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo', hotel_tz_policy TEXT NOT NULL DEFAULT 'follow-tz',
      selected_nodes_json TEXT NOT NULL DEFAULT '[]', active_block_id TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', home_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo',
      dates_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE blocks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'activity', start_utc INTEGER NOT NULL, end_utc INTEGER NOT NULL, topic TEXT NOT NULL,
      location TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '', lat REAL, lng REAL,
      category TEXT NOT NULL DEFAULT 'activity', travel_mode TEXT NOT NULL DEFAULT 'transit',
      duration_text TEXT NOT NULL DEFAULT '', cost_estimate TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
      updated_by TEXT NOT NULL DEFAULT 'user', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE session_map_snapshots (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      image_base64 TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, zoom REAL NOT NULL,
      center_json TEXT NOT NULL, bounds_json TEXT NOT NULL, drawings_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL, PRIMARY KEY (session_id, project_id));
  `);
  const ts = '2026-01-01T00:00:00.000Z';
  legacy.exec(`
    INSERT INTO sessions VALUES ('sess_old_one', 'proj_b', 'Asia/Tokyo', 'follow-tz', '[]', NULL, '${ts}', '${ts}');
    INSERT INTO sessions VALUES ('sess_old_empty', NULL, 'Asia/Tokyo', 'follow-tz', '[]', NULL, '${ts}', '${ts}');
    INSERT INTO projects VALUES ('proj_a', 'sess_old_one', 'Trip A', '', 'Asia/Tokyo', '["2026-05-14"]', '${ts}', '${ts}');
    INSERT INTO projects VALUES ('proj_b', 'sess_old_one', 'Trip B', '', 'Asia/Tokyo', '["2026-05-14"]', '${ts}', '2026-02-01T00:00:00.000Z');
    INSERT INTO blocks (id, project_id, start_utc, end_utc, topic, created_at, updated_at)
      VALUES ('blk_1', 'proj_a', 1, 2, 'Kept block', '${ts}', '${ts}');
    INSERT INTO session_map_snapshots VALUES ('sess_old_one', 'proj_a', 'x', 1, 1, 1, '{}', '{}', '[]', '${ts}');
  `);
  legacy.close();

  const dbMod = await import('./db.js');
  const raw = new DatabaseSync(path.join(tmpDir, 'trip_planner.db'));
  try {
    // data survived, ownership column is gone, old sessions are gone, backup was written
    assert.equal(dbMod.getProject('proj_a')?.name, 'Trip A');
    assert.equal(dbMod.listBlocks('proj_a').length, 1);
    const cols = (raw.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(!cols.includes('session_id'));
    assert.equal(dbMod.getSession('sess_old_one'), null);
    assert.ok(fs.readdirSync(tmpDir).some((f) => f.startsWith('trip_planner.pre-project-first.')));
    // foreign keys still enforced & cascading after the table rebuild
    const fk = raw.prepare("PRAGMA foreign_key_list(blocks)").all() as Array<{ table: string }>;
    assert.equal(fk[0].table, 'projects');

    // old key claims: active project of the old session first, all its projects listed, empty sessions skipped
    const claimed = dbMod.claimLegacySessionKey('sess_old_one');
    assert.equal(claimed?.activeProjectId, 'proj_b');
    assert.deepEqual([...(claimed?.projectIds ?? [])].sort(), ['proj_a', 'proj_b']);
    assert.equal(dbMod.claimLegacySessionKey('sess_old_one'), null, 'old key is deleted after one claim');
    assert.equal(dbMod.claimLegacySessionKey('sess_old_empty'), null);
    assert.equal(dbMod.claimLegacySessionKey('../etc'), null);

    // a fresh session can be minted for the migrated project, and it is new (not the old key)
    const fresh = dbMod.createSession('proj_b');
    assert.notEqual(fresh.sessionId, 'sess_old_one');
    assert.equal(dbMod.getSnapshot(fresh.sessionId).project.name, 'Trip B');

    // deleting a migrated project still cascades to its blocks
    assert.equal(dbMod.deleteProject('proj_a'), true);
    assert.equal(dbMod.listBlocks('proj_a').length, 0);
  } finally {
    raw.close();
    dbMod.closeDatabase();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
