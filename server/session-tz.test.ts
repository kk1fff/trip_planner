import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

test('Sessions view a project in the PROJECT timezone unless the user pins another; migration resets browser-derived zones', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tripcanvas-session-tz-test-'));
  const prev = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;

  // A project-first DB from the previous release: sessions lack display_tz_pinned and hold
  // the browser timezone that used to be copied into every new session.
  const old = new DatabaseSync(path.join(tmpDir, 'trip_planner.db'));
  const ts = '2026-01-01T00:00:00.000Z';
  old.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      home_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo', dates_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      display_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo', hotel_tz_policy TEXT NOT NULL DEFAULT 'follow-tz',
      selected_nodes_json TEXT NOT NULL DEFAULT '[]', active_block_id TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_user_seen_at TEXT NOT NULL, expires_at INTEGER NOT NULL);
    INSERT INTO projects VALUES ('proj_seoul', 'Seoul', '', 'Asia/Seoul', '[]', '${ts}', '${ts}');
    INSERT INTO sessions VALUES ('sess_browser_la', 'proj_seoul', 'America/Los_Angeles', 'follow-tz', '[]', NULL,
      '${ts}', '${ts}', '${ts}', ${Date.now() + 3600_000});
  `);
  old.close();

  const dbMod = await import('./db.js');
  try {
    // migration: the browser-derived zone is dropped, the session now follows the project
    const migrated = dbMod.getSession('sess_browser_la');
    assert.equal(migrated?.displayTimezone, 'Asia/Seoul');
    assert.equal(migrated?.displayTimezonePinned, false);

    // a brand-new session on a project in another zone views the project zone
    const sess = dbMod.createSession('proj_seoul');
    assert.equal(sess.displayTimezone, 'Asia/Seoul');
    assert.equal(sess.displayTimezonePinned, false);

    // explicit choice pins; choosing the project zone again unpins
    const pinned = dbMod.updateSessionState(sess.sessionId, { displayTimezone: 'America/Los_Angeles' });
    assert.equal(pinned.displayTimezone, 'America/Los_Angeles');
    assert.equal(pinned.displayTimezonePinned, true);
    const unpinned = dbMod.updateSessionState(sess.sessionId, { displayTimezone: 'Asia/Seoul' });
    assert.equal(unpinned.displayTimezone, 'Asia/Seoul');
    assert.equal(unpinned.displayTimezonePinned, false);

    // changing the project zone moves unpinned sessions but not pinned ones
    const other = dbMod.createSession('proj_seoul');
    dbMod.updateSessionState(sess.sessionId, { displayTimezone: 'Europe/Paris' });
    dbMod.updateProject('proj_seoul', { homeTimezone: 'Asia/Tokyo' });
    assert.equal(dbMod.getSession(other.sessionId)?.displayTimezone, 'Asia/Tokyo');
    assert.equal(dbMod.getSession(sess.sessionId)?.displayTimezone, 'Europe/Paris');
    assert.equal(dbMod.getSnapshot(other.sessionId).session.displayTimezone, 'Asia/Tokyo');

    // a session pinned to a zone the project then adopts goes back to following the project
    dbMod.updateProject('proj_seoul', { homeTimezone: 'Europe/Paris' });
    assert.equal(dbMod.getSession(sess.sessionId)?.displayTimezonePinned, false);
    dbMod.updateProject('proj_seoul', { homeTimezone: 'Asia/Tokyo' });
    assert.equal(dbMod.getSession(sess.sessionId)?.displayTimezone, 'Asia/Tokyo');

    // other session fields still update independently
    const policy = dbMod.updateSessionState(other.sessionId, { hotelTzPolicy: 'pin-local' });
    assert.equal(policy.hotelTzPolicy, 'pin-local');
    assert.equal(policy.displayTimezonePinned, false);
  } finally {
    dbMod.closeDatabase();
    if (prev === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
