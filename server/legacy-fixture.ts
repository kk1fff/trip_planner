import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** The SQLite schema of the last release before Postgres (project-first, with display_tz_pinned). */
export const LEGACY_DDL = `
  PRAGMA foreign_keys = ON;
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    home_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo', dates_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    display_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo', display_tz_pinned INTEGER NOT NULL DEFAULT 0,
    hotel_tz_policy TEXT NOT NULL DEFAULT 'follow-tz', selected_nodes_json TEXT NOT NULL DEFAULT '[]',
    active_block_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    last_user_seen_at TEXT NOT NULL, expires_at INTEGER NOT NULL);
  CREATE TABLE legacy_session_keys (
    old_key TEXT PRIMARY KEY, active_project_id TEXT NOT NULL, project_ids_json TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE blocks (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'activity', start_utc INTEGER NOT NULL, end_utc INTEGER NOT NULL, topic TEXT NOT NULL,
    location TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '', lat REAL, lng REAL,
    category TEXT NOT NULL DEFAULT 'activity', travel_mode TEXT NOT NULL DEFAULT 'transit',
    duration_text TEXT NOT NULL DEFAULT '', cost_estimate TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
    places_json TEXT NOT NULL DEFAULT '[]', updated_by TEXT NOT NULL DEFAULT 'user',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE day_hotels (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    slot TEXT NOT NULL, local_date TEXT NOT NULL, local_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo',
    local_time TEXT NOT NULL DEFAULT '', instant_utc INTEGER, name TEXT NOT NULL,
    location TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '', lat REAL, lng REAL,
    notes TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, UNIQUE(project_id, slot, local_date));
  CREATE TABLE project_versions (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    version_num INTEGER NOT NULL, actor TEXT NOT NULL DEFAULT 'user', action TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '', checkpoint_name TEXT, snapshot_json TEXT NOT NULL,
    diff_json TEXT NOT NULL, touched_blocks_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL,
    UNIQUE(project_id, version_num));
  CREATE TABLE session_map_snapshots (
    session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    image_base64 TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, zoom REAL NOT NULL,
    center_json TEXT NOT NULL, bounds_json TEXT NOT NULL, drawings_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL);
`;

export const LEGACY_TS = '2026-01-01T00:00:00.000Z';
export const LEGACY_T0 = Date.UTC(2026, 3, 1, 1, 0);

/**
 * Builds `<dir>/trip_planner.db` the way the previous release left it:
 *  - proj_a "Trip A": 2 blocks (one with places), a hotel, versions 1 and 2, two sessions
 *    (one pinned to another zone), a map snapshot
 *  - proj_b "Trip B": a block but no history at all
 *  - a claimable legacy session key
 */
export function buildLegacySqlite(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'trip_planner.db');
  const db = new DatabaseSync(file);
  db.exec(LEGACY_DDL);
  const ts = LEGACY_TS;
  const places = JSON.stringify([{ id: 'pl1', type: 'cafe', title: 'Coffee', address: 'x', lat: 35.7, lng: 139.8 }]);
  const blockA1 = {
    id: 'blk_a1', projectId: 'proj_a', kind: 'activity', startUtc: LEGACY_T0, endUtc: LEGACY_T0 + 3600_000, topic: 'Senso-ji',
    location: 'Asakusa', address: '', lat: 35.71, lng: 139.79, category: 'sightseeing', travelMode: 'transit',
    durationText: '', costEstimate: '', notes: 'Go early', places: JSON.parse(places), updatedBy: 'user', createdAt: ts, updatedAt: ts,
  };
  const snapshotV1 = { project: { name: 'Trip A', description: 'first trip', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01'] }, blocks: [], hotels: [] };
  const blockA2 = {
    id: 'blk_a2', projectId: 'proj_a', kind: 'transition', startUtc: LEGACY_T0 + 3600_000, endUtc: LEGACY_T0 + 7200_000, topic: 'Metro',
    location: '', address: '', lat: null, lng: null, category: 'activity', travelMode: 'transit',
    durationText: '30 min', costEstimate: '¥210', notes: '', places: [], updatedBy: 'agent', createdAt: ts, updatedAt: ts,
  };
  const hotelA1 = {
    id: 'hot_a1', projectId: 'proj_a', slot: 'start', localDate: '2026-04-01', localTimezone: 'Asia/Tokyo', localTime: '08:00',
    instantUtc: Date.UTC(2026, 2, 31, 23, 0), name: 'Hotel A', location: '', address: '', lat: 35.6, lng: 139.7, notes: '', updatedAt: ts,
  };
  // the newest snapshot equals the live rows (a consistent legacy database)
  const snapshotV2 = { ...snapshotV1, blocks: [blockA1, blockA2], hotels: [hotelA1] };
  const emptyDiff = { addedCount: 0, modifiedCount: 0, removedCount: 0, projectChanges: [], blocks: [], hotels: [] };
  const addDiff = { ...emptyDiff, addedCount: 1, blocks: [{ id: 'blk_a1', kind: 'activity', topic: 'Senso-ji', status: 'added', afterBlock: blockA1 }] };

  db.exec(`
    INSERT INTO projects VALUES ('proj_a', 'Trip A', 'first trip', 'Asia/Tokyo', '["2026-04-01"]', '${ts}', '2026-02-01T00:00:00.000Z');
    INSERT INTO projects VALUES ('proj_b', 'Trip B', '', 'Europe/Paris', '[]', '${ts}', '${ts}');
    INSERT INTO blocks VALUES ('blk_a1', 'proj_a', 'activity', ${LEGACY_T0}, ${LEGACY_T0 + 3600_000}, 'Senso-ji', 'Asakusa', '', 35.71, 139.79,
      'sightseeing', 'transit', '', '', 'Go early', '${places}', 'user', '${ts}', '${ts}');
    INSERT INTO blocks VALUES ('blk_a2', 'proj_a', 'transition', ${LEGACY_T0 + 3600_000}, ${LEGACY_T0 + 7200_000}, 'Metro', '', '', NULL, NULL,
      'activity', 'transit', '30 min', '¥210', '', '[]', 'agent', '${ts}', '${ts}');
    INSERT INTO blocks VALUES ('blk_b1', 'proj_b', 'activity', ${LEGACY_T0}, ${LEGACY_T0 + 1800_000}, 'Louvre', '', '', NULL, NULL,
      'activity', 'transit', '', '', '', '[]', 'user', '${ts}', '${ts}');
    INSERT INTO day_hotels VALUES ('hot_a1', 'proj_a', 'start', '2026-04-01', 'Asia/Tokyo', '08:00', ${Date.UTC(2026, 2, 31, 23, 0)},
      'Hotel A', '', '', 35.6, 139.7, '', '${ts}');
    INSERT INTO sessions VALUES ('sess_a_unpinned', 'proj_a', 'Asia/Tokyo', 0, 'follow-tz', '["blk:blk_a1"]', 'blk_a1', '${ts}', '${ts}', '${ts}', ${Date.now() + 3600_000});
    INSERT INTO sessions VALUES ('sess_a_pinned', 'proj_a', 'Europe/Paris', 1, 'pin-local', '[]', NULL, '${ts}', '${ts}', '${ts}', ${Date.now() + 3600_000});
    INSERT INTO session_map_snapshots VALUES ('sess_a_unpinned', 'proj_a', 'iVBORw0KGgo=', 10, 10, 12,
      '{"lat":35.6,"lng":139.7}', '{"north":36,"south":35,"east":140,"west":139}', '[]', '${ts}');
    INSERT INTO legacy_session_keys VALUES ('sess_old_key', 'proj_b', '["proj_a","proj_b"]', '${ts}');
  `);
  const ins = db.prepare('INSERT INTO project_versions VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  ins.run('ver_a1', 'proj_a', 1, 'user', 'create_project', 'Created', null, JSON.stringify(snapshotV1), JSON.stringify(emptyDiff), '[]', ts);
  ins.run('ver_a2', 'proj_a', 2, 'user', 'create_block', 'Added Senso-ji', 'Milestone', JSON.stringify(snapshotV2), JSON.stringify(addDiff), '["blk_a1"]', ts);
  db.close();
  return file;
}
