import fs from 'node:fs';
import { toJson } from '../postgres/json.js';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type pg from 'pg';
import type { ProjectVersionSnapshot, VersionDiff } from '../../../shared/types.js';
import { normalizeTimezone } from '../../../shared/timezone.js';
import { parsePlacesJson } from '../../../shared/places.js';
import { summarizeVersionDiff } from '../../../shared/versioning.js';
import { nowIso } from '../../domain/common.js';
import { SHAPE_VERSION, sessionBag, versionBag } from '../postgres/rows.js';
import { buildSnapshot, insertVersion, latestSnapshot, touchedKeysFromDiff } from '../postgres/tx.js';
import { computeVersionDiff } from '../../../shared/versioning.js';

/**
 * One-time import of the legacy SQLite database (design doc, section 10).
 *
 * Runs under the startup advisory lock. The decision is recorded in `app_meta['sqlite_import']`
 * and is the ONLY criterion: once any marker exists, the SQLite file is never read again.
 * The legacy files are copied to a temp folder and opened there, so the originals (mounted
 * read-only in production) are never touched and remain the rollback path.
 */

export const LEGACY_DB_FILE = 'trip_planner.db';
export const IMPORT_MARKER_KEY = 'sqlite_import';

export type ImportStatus = 'imported' | 'fresh_install' | 'skipped_nonempty' | 'already_decided';

export interface ImportReport {
  status: ImportStatus;
  /** Present when status is `imported`. */
  counts?: Record<string, number>;
  /** The status recorded by an earlier start, when status is `already_decided`. */
  earlier?: string;
  note?: string;
}

type Row = Record<string, unknown>;

function parseJson<T>(raw: unknown, what: string, fallback?: T): T {
  if (raw === null || raw === undefined || raw === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`SQLite import aborted: ${what} is empty.`);
  }
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    throw new Error(`SQLite import aborted: ${what} is not valid JSON.`);
  }
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export async function readImportMarker(client: pg.PoolClient): Promise<{ status: string } | null> {
  const { rows } = await client.query('SELECT value FROM app_meta WHERE key = $1', [IMPORT_MARKER_KEY]);
  return rows[0] ? (rows[0].value as { status: string }) : null;
}

async function writeMarker(client: pg.PoolClient, value: Record<string, unknown>): Promise<void> {
  await client.query(
    `INSERT INTO app_meta (key, value, written_at) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO NOTHING`,
    [IMPORT_MARKER_KEY, toJson(value), nowIso()]
  );
}

function copyLegacyDb(dir: string): { path: string; cleanup: () => void } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tripcanvas-import-'));
  for (const suffix of ['', '-wal']) {
    const src = path.join(dir, LEGACY_DB_FILE + suffix);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmp, LEGACY_DB_FILE + suffix));
  }
  return { path: path.join(tmp, LEGACY_DB_FILE), cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

/** Only "does not exist" means absent; permission problems and the like must stop startup. */
function legacyFileExists(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new Error(`SQLite import aborted: cannot access ${file}: ${(err as Error).message}`);
  }
}

/** Caller holds the startup advisory lock. `dir` is where `trip_planner.db` would live. */
export async function runSqliteImport(
  client: pg.PoolClient,
  dir: string | undefined
): Promise<ImportReport> {
  const marker = await readImportMarker(client);
  if (marker) return { status: 'already_decided', earlier: marker.status };

  const legacyFile = dir ? path.join(dir, LEGACY_DB_FILE) : null;
  if (!legacyFile || !legacyFileExists(legacyFile)) {
    // No marker is written: a wrong path or a late mount must not turn into a permanent decision.
    // Data created in the meantime is protected by the "Postgres already has projects" check below.
    console.warn(
      legacyFile
        ? `No legacy SQLite database at ${legacyFile}; starting empty.`
        : 'SQLITE_IMPORT_DIR is not set; starting without a SQLite import.'
    );
    return { status: 'fresh_install' };
  }

  const existing = await client.query('SELECT count(*)::int AS n FROM projects');
  if (existing.rows[0].n > 0) {
    await writeMarker(client, { status: 'skipped_nonempty', existingProjects: existing.rows[0].n });
    console.warn(
      `SQLite import skipped: ${legacyFile} exists but Postgres already has ${existing.rows[0].n} project(s). ` +
        'Nothing was imported; the legacy file was left untouched.'
    );
    return { status: 'skipped_nonempty', note: 'Postgres already contained projects.' };
  }

  const copy = copyLegacyDb(dir!);
  let src: DatabaseSync | undefined;
  try {
    src = new DatabaseSync(copy.path);
    const check = src.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
    if (check.length !== 1 || Object.values(check[0])[0] !== 'ok') {
      throw new Error(`SQLite import aborted: the legacy database failed its integrity check (${JSON.stringify(check).slice(0, 300)}).`);
    }
    await client.query('BEGIN');
    try {
      const counts = await importAll(client, src!);
      await writeMarker(client, { status: 'imported', counts, at: nowIso() });
      await client.query('COMMIT');
      return { status: 'imported', counts };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  } finally {
    src?.close();
    copy.cleanup();
  }
}

function all(src: DatabaseSync, sql: string): Row[] {
  return src.prepare(sql).all() as Row[];
}

function hasTable(src: DatabaseSync, name: string): boolean {
  return Boolean(src.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

async function importAll(client: pg.PoolClient, src: DatabaseSync): Promise<Record<string, number>> {
  const projCols = all(src, 'PRAGMA table_info(projects)').map((c) => String(c.name));
  if (projCols.includes('session_id')) {
    throw new Error(
      'SQLite import aborted: the legacy database predates the project-first schema. ' +
        'Start the previous app version once so it migrates the file, then retry.'
    );
  }

  const counts: Record<string, number> = {};

  // projects (version filled in below)
  const projects = all(src, 'SELECT * FROM projects ORDER BY created_at, id');
  for (const p of projects) {
    const dates = parseJson<unknown[]>(p.dates_json, `projects.dates_json (${p.id})`, []);
    await client.query(
      'INSERT INTO projects (id, current_version, created_at, updated_at, data) VALUES ($1, 0, $2, $3, $4::jsonb)',
      [
        p.id,
        p.created_at,
        p.updated_at,
        toJson({
          v: SHAPE_VERSION,
          name: String(p.name),
          description: String(p.description ?? ''),
          homeTimezone: normalizeTimezone(String(p.home_timezone ?? 'Asia/Tokyo'), 'Asia/Tokyo'),
          dates: dates.map(String),
        }),
      ]
    );
  }
  counts.projects = projects.length;

  const blocks = all(src, 'SELECT * FROM blocks ORDER BY created_at, id');
  for (const b of blocks) {
    await client.query(
      `INSERT INTO blocks (id, project_id, start_utc, end_utc, created_at, updated_at, data)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        b.id,
        b.project_id,
        Number(b.start_utc),
        Number(b.end_utc),
        b.created_at,
        b.updated_at,
        toJson({
          v: SHAPE_VERSION,
          kind: b.kind === 'transition' ? 'transition' : 'activity',
          topic: String(b.topic),
          location: String(b.location ?? ''),
          address: String(b.address ?? ''),
          lat: num(b.lat),
          lng: num(b.lng),
          category: String(b.category ?? 'activity'),
          travelMode: String(b.travel_mode ?? 'transit'),
          durationText: String(b.duration_text ?? ''),
          costEstimate: String(b.cost_estimate ?? ''),
          notes: String(b.notes ?? ''),
          places: parsePlacesJson(b.places_json),
          updatedBy: b.updated_by === 'agent' ? 'agent' : 'user',
        }),
      ]
    );
  }
  counts.blocks = blocks.length;

  const hotels = all(src, 'SELECT * FROM day_hotels ORDER BY local_date, slot, id');
  for (const h of hotels) {
    await client.query(
      `INSERT INTO day_hotels (id, project_id, slot, local_date, instant_utc, updated_at, data)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        h.id,
        h.project_id,
        h.slot === 'end' ? 'end' : 'start',
        h.local_date,
        num(h.instant_utc),
        h.updated_at,
        toJson({
          v: SHAPE_VERSION,
          localTimezone: normalizeTimezone(String(h.local_timezone ?? 'Asia/Tokyo'), 'Asia/Tokyo'),
          localTime: String(h.local_time ?? ''),
          name: String(h.name),
          location: String(h.location ?? ''),
          address: String(h.address ?? ''),
          lat: num(h.lat),
          lng: num(h.lng),
          notes: String(h.notes ?? ''),
        }),
      ]
    );
  }
  counts.day_hotels = hotels.length;

  const versions = all(src, 'SELECT * FROM project_versions ORDER BY project_id, version_num');
  for (const v of versions) {
    const diff = parseJson<VersionDiff>(v.diff_json, `project_versions.diff_json (${v.id})`);
    const snapshot = parseJson<ProjectVersionSnapshot>(v.snapshot_json, `project_versions.snapshot_json (${v.id})`);
    const touched = parseJson<unknown[]>(v.touched_blocks_json, `project_versions.touched_blocks_json (${v.id})`, []);
    const checkpoint = v.checkpoint_name ? String(v.checkpoint_name) : null;
    await client.query(
      `INSERT INTO project_versions (id, project_id, version_num, base_version, is_checkpoint, created_at, data)
       VALUES ($1, $2, $3, NULL, $4, $5, $6::jsonb)`,
      [
        v.id,
        v.project_id,
        Number(v.version_num),
        checkpoint !== null,
        v.created_at,
        toJson(
          versionBag({
            actor: v.actor === 'agent' ? 'agent' : 'user',
            action: String(v.action),
            summary: String(v.summary ?? ''),
            checkpointName: checkpoint,
            touchedBlockIds: touched.map(String),
            touchedKeys: touchedKeysFromDiff(diff),
            addedCount: Number(diff.addedCount ?? 0),
            modifiedCount: Number(diff.modifiedCount ?? 0),
            removedCount: Number(diff.removedCount ?? 0),
            unconditionalReason: null,
          })
        ),
      ]
    );
    await client.query(
      'INSERT INTO project_version_payloads (version_id, snapshot, diff) VALUES ($1, $2::jsonb, $3::jsonb)',
      [v.id, toJson(snapshot), toJson(diff)]
    );
  }
  counts.project_versions = versions.length;

  // Version counter per project: highest history number; projects without history get a baseline.
  let baselines = 0;
  let syncs = 0;
  for (const p of projects) {
    const { rows } = await client.query(
      'SELECT count(*)::int AS n, coalesce(max(version_num), 0)::int AS max FROM project_versions WHERE project_id = $1',
      [p.id]
    );
    const { n, max } = rows[0] as { n: number; max: number };
    if (n !== max) {
      throw new Error(`SQLite import aborted: version numbers of project ${p.id} are not contiguous (${n} rows, max ${max}).`);
    }
    let current = max;
    if (n === 0) {
      const snapshot = await buildSnapshot(client, String(p.id));
      const hasAgent = snapshot.blocks.some((b) => b.updatedBy === 'agent');
      await insertVersion(client, {
        projectId: String(p.id),
        versionNum: 1,
        baseVersion: null,
        actor: hasAgent ? 'agent' : 'user',
        action: 'initial_snapshot',
        summary:
          snapshot.blocks.length > 0
            ? `Initial snapshot (${snapshot.blocks.length} blocks, ${snapshot.hotels.length} hotels)`
            : `Created project "${snapshot.project.name}"`,
        prevSnapshot: null,
        snapshot,
        summarize: summarizeVersionDiff,
      });
      current = 1;
      baselines++;
    } else {
      // History is only trustworthy if its newest snapshot equals the live rows. If the legacy app
      // ever changed content without recording a version, record that drift now, so the first
      // new edit does not absorb it and an undo does not silently lose it.
      const prev = await latestSnapshot(client, String(p.id));
      const live = await buildSnapshot(client, String(p.id));
      const d = prev ? computeVersionDiff(prev.snapshot, live) : null;
      if (prev && d && (d.addedCount || d.modifiedCount || d.removedCount || d.projectChanges.length)) {
        await insertVersion(client, {
          projectId: String(p.id),
          versionNum: max + 1,
          baseVersion: null,
          actor: 'user',
          action: 'import_sync',
          summary: 'Changes made before the database migration that had no history entry',
          prevSnapshot: prev.snapshot,
          snapshot: live,
          summarize: summarizeVersionDiff,
        });
        current = max + 1;
        syncs++;
      }
    }
    await client.query('UPDATE projects SET current_version = $2 WHERE id = $1', [p.id, current]);
  }
  counts.baseline_versions_created = baselines;
  counts.sync_versions_created = syncs;

  const sessions = hasTable(src, 'sessions') ? all(src, 'SELECT * FROM sessions ORDER BY created_at, session_id') : [];
  for (const s of sessions) {
    await client.query(
      `INSERT INTO sessions (session_id, project_id, expires_at, created_at, updated_at, data)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        s.session_id,
        s.project_id,
        Number(s.expires_at),
        s.created_at,
        s.updated_at,
        toJson(
          sessionBag({
            displayTimezone: String(s.display_timezone ?? 'Asia/Tokyo'),
            displayTimezonePinned: Number(s.display_tz_pinned) === 1,
            hotelTzPolicy: s.hotel_tz_policy === 'pin-local' ? 'pin-local' : 'follow-tz',
            selectedNodes: parseJson<unknown[]>(s.selected_nodes_json, `sessions.selected_nodes_json (${s.session_id})`, []).map(String),
            activeBlockId: s.active_block_id ? String(s.active_block_id) : null,
            lastUserSeenAt: String(s.last_user_seen_at ?? s.created_at),
          })
        ),
      ]
    );
  }
  counts.sessions = sessions.length;

  const snaps = hasTable(src, 'session_map_snapshots') ? all(src, 'SELECT * FROM session_map_snapshots') : [];
  for (const m of snaps) {
    await client.query(
      `INSERT INTO session_map_snapshots (session_id, project_id, image_base64, updated_at, data)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        m.session_id,
        m.project_id,
        String(m.image_base64),
        m.updated_at,
        toJson({
          v: SHAPE_VERSION,
          width: Number(m.width),
          height: Number(m.height),
          zoom: Number(m.zoom),
          center: parseJson(m.center_json, `session_map_snapshots.center_json (${m.session_id})`),
          bounds: parseJson(m.bounds_json, `session_map_snapshots.bounds_json (${m.session_id})`),
          drawings: parseJson(m.drawings_json, `session_map_snapshots.drawings_json (${m.session_id})`, []),
        }),
      ]
    );
  }
  counts.session_map_snapshots = snaps.length;

  const legacy = hasTable(src, 'legacy_session_keys') ? all(src, 'SELECT * FROM legacy_session_keys') : [];
  for (const l of legacy) {
    await client.query(
      `INSERT INTO legacy_session_keys (old_key, active_project_id, created_at, data) VALUES ($1, $2, $3, $4::jsonb)`,
      [
        l.old_key,
        l.active_project_id,
        l.created_at,
        toJson({
          v: SHAPE_VERSION,
          projectIds: parseJson<unknown[]>(l.project_ids_json, `legacy_session_keys.project_ids_json (${l.old_key})`, []).map(String),
        }),
      ]
    );
  }
  counts.legacy_session_keys = legacy.length;

  // Verify before the caller commits: row counts must match what we read.
  for (const [table, expected] of Object.entries({
    projects: projects.length,
    blocks: blocks.length,
    day_hotels: hotels.length,
    sessions: sessions.length,
    session_map_snapshots: snaps.length,
    legacy_session_keys: legacy.length,
  })) {
    const got = (await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
    if (got !== expected) {
      throw new Error(`SQLite import aborted: ${table} has ${got} rows after import, expected ${expected}.`);
    }
  }
  const versionRows = (await client.query('SELECT count(*)::int AS n FROM project_versions')).rows[0].n;
  if (versionRows !== versions.length + baselines + syncs) {
    throw new Error(`SQLite import aborted: project_versions has ${versionRows} rows, expected ${versions.length + baselines + syncs}.`);
  }
  return counts;
}
