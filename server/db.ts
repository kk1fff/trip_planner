import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  AppSnapshot,
  BlockCategory,
  BlockKind,
  BlockPlace,
  DayHotel,
  HotelSlot,
  HotelTzPolicy,
  MapDrawingStroke,
  MapSnapshotRecord,
  MapViewportBounds,
  Project,
  ProjectVersionDetail,
  ProjectVersionSnapshot,
  ProjectVersionSummary,
  SessionState,
  TravelMode,
  TripBlock,
  VersionActor,
  VersionDiff,
} from '../shared/types.js';
import {
  ISO_DATE_RE,
  addDaysIso,
  assertIsoDate,
  getTodayDateStr,
  normalizeTimezone,
  parseTimeToMinutes,
  zonedLocalToUtcMs,
} from '../shared/timezone.js';
import { normalizePlaces, parsePlacesJson } from '../shared/places.js';
import { computeVersionDiff, summarizeVersionDiff } from '../shared/versioning.js';

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'trip_planner.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
`);

/** Session lifetime. Only browser (user) activity renews it; MCP calls never do. */
export const SESSION_TTL_MS =
  Math.max(1, Number(process.env.SESSION_TTL_DAYS) || 3) * 24 * 60 * 60 * 1000;

/**
 * One-time migration from the legacy session-owns-projects schema to the project-first schema.
 * - projects lose `session_id` (a project is now the root entity)
 * - old sessions / map snapshots are dropped (transient UI state)
 * - old session keys are remembered in `legacy_session_keys` so old `?session=` URLs can be
 *   redirected to a project URL exactly once, then deleted.
 */
function migrateToProjectFirst(): void {
  const cols = db.prepare('PRAGMA table_info(projects)').all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === 'session_id')) return;

  try {
    const backup = path.join(DATA_DIR, `trip_planner.pre-project-first.${Date.now()}.db`);
    db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  } catch (err) {
    // Never rebuild tables without a restore point.
    throw new Error(
      `Aborting project-first migration: could not write a pre-migration backup (${(err as Error).message})`
    );
  }

  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS legacy_session_keys (
        old_key TEXT PRIMARY KEY,
        active_project_id TEXT NOT NULL,
        project_ids_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    const hasSessions = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'")
      .get();
    if (hasSessions) {
      const sessions = db
        .prepare('SELECT session_id, active_project_id FROM sessions')
        .all() as Array<{ session_id: string; active_project_id: string | null }>;
      const insertLegacy = db.prepare(
        `INSERT OR REPLACE INTO legacy_session_keys (old_key, active_project_id, project_ids_json, created_at)
         VALUES (?, ?, ?, ?)`
      );
      for (const sess of sessions) {
        const ids = (
          db
            .prepare('SELECT id FROM projects WHERE session_id = ? ORDER BY updated_at DESC')
            .all(sess.session_id) as Array<{ id: string }>
        ).map((r) => r.id);
        if (ids.length === 0) continue;
        const active =
          sess.active_project_id && ids.includes(sess.active_project_id)
            ? sess.active_project_id
            : ids[0];
        insertLegacy.run(sess.session_id, active, JSON.stringify(ids), new Date().toISOString());
      }
    }
    db.exec(`
      CREATE TABLE projects_new (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        home_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo',
        dates_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO projects_new (id, name, description, home_timezone, dates_json, created_at, updated_at)
        SELECT id, name, description, home_timezone, dates_json, created_at, updated_at FROM projects;
      DROP TABLE projects;
      ALTER TABLE projects_new RENAME TO projects;
      DROP TABLE IF EXISTS session_map_snapshots;
      DROP TABLE IF EXISTS sessions;
    `);
    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length > 0) {
      throw new Error(`Aborting project-first migration: ${violations.length} foreign key violation(s).`);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

migrateToProjectFirst();

db.exec(`
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    home_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo',
    dates_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    display_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo',
    display_tz_pinned INTEGER NOT NULL DEFAULT 0,
    hotel_tz_policy TEXT NOT NULL DEFAULT 'follow-tz',
    selected_nodes_json TEXT NOT NULL DEFAULT '[]',
    active_block_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_user_seen_at TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS legacy_session_keys (
    old_key TEXT PRIMARY KEY,
    active_project_id TEXT NOT NULL,
    project_ids_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS blocks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'activity',
    start_utc INTEGER NOT NULL,
    end_utc INTEGER NOT NULL,
    topic TEXT NOT NULL,
    location TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    lat REAL,
    lng REAL,
    category TEXT NOT NULL DEFAULT 'activity',
    travel_mode TEXT NOT NULL DEFAULT 'transit',
    duration_text TEXT NOT NULL DEFAULT '',
    cost_estimate TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    places_json TEXT NOT NULL DEFAULT '[]',
    updated_by TEXT NOT NULL DEFAULT 'user',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS day_hotels (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    slot TEXT NOT NULL,
    local_date TEXT NOT NULL,
    local_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo',
    local_time TEXT NOT NULL DEFAULT '',
    instant_utc INTEGER,
    name TEXT NOT NULL,
    location TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    lat REAL,
    lng REAL,
    notes TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    UNIQUE(project_id, slot, local_date)
  );

  CREATE TABLE IF NOT EXISTS project_versions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    version_num INTEGER NOT NULL,
    actor TEXT NOT NULL DEFAULT 'user',
    action TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    checkpoint_name TEXT,
    snapshot_json TEXT NOT NULL,
    diff_json TEXT NOT NULL,
    touched_blocks_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    UNIQUE(project_id, version_num)
  );

  CREATE TABLE IF NOT EXISTS session_map_snapshots (
    session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    image_base64 TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    zoom REAL NOT NULL,
    center_json TEXT NOT NULL,
    bounds_json TEXT NOT NULL,
    drawings_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
  CREATE INDEX IF NOT EXISTS idx_blocks_project_start ON blocks(project_id, start_utc);
  CREATE INDEX IF NOT EXISTS idx_hotels_project ON day_hotels(project_id);
  CREATE INDEX IF NOT EXISTS idx_versions_project_num ON project_versions(project_id, version_num DESC);
`);

/**
 * Sessions used to be created with the viewer's browser timezone as their display zone, which
 * made every plan render in the viewer's zone on load. A session now only deviates from the
 * project's timezone when the user explicitly pins another one (display_tz_pinned = 1).
 * Existing stored zones came from browsers, not from deliberate choices, so they are reset.
 */
{
  const sessionCols = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name?: string }>;
  if (!sessionCols.some((c) => c.name === 'display_tz_pinned')) {
    db.exec('BEGIN');
    try {
      db.exec('ALTER TABLE sessions ADD COLUMN display_tz_pinned INTEGER NOT NULL DEFAULT 0');
      db.exec(
        `UPDATE sessions SET display_timezone =
           (SELECT home_timezone FROM projects WHERE projects.id = sessions.project_id)`
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

/** Blocks gained an ordered `places_json` list; add the column to existing databases. */
{
  const blockCols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name?: string }>;
  if (!blockCols.some((c) => c.name === 'places_json')) {
    db.exec("ALTER TABLE blocks ADD COLUMN places_json TEXT NOT NULL DEFAULT '[]'");
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

const STRICT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function isValidId(raw: unknown): raw is string {
  return typeof raw === 'string' && STRICT_ID_RE.test(raw);
}

function validateCoord(val: number | null | undefined, min: number, max: number, label: string): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
    throw new Error(`Invalid ${label}: must be between ${min} and ${max}.`);
  }
  return val;
}

function mapProject(row: Record<string, unknown>): Project {
  let dates: string[] = [];
  try {
    const parsed = JSON.parse(String(row.dates_json ?? '[]'));
    if (Array.isArray(parsed)) dates = parsed.map(String).sort();
  } catch {
    dates = [];
  }
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    homeTimezone: normalizeTimezone(String(row.home_timezone ?? 'Asia/Tokyo')),
    dates,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapBlock(row: Record<string, unknown>): TripBlock {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    kind: row.kind === 'transition' ? 'transition' : 'activity',
    startUtc: Number(row.start_utc),
    endUtc: Number(row.end_utc),
    topic: String(row.topic),
    location: String(row.location ?? ''),
    address: String(row.address ?? ''),
    lat: row.lat === null || row.lat === undefined ? null : Number(row.lat),
    lng: row.lng === null || row.lng === undefined ? null : Number(row.lng),
    category: String(row.category ?? 'activity') as BlockCategory,
    travelMode: String(row.travel_mode ?? 'transit') as TravelMode,
    durationText: String(row.duration_text ?? ''),
    costEstimate: String(row.cost_estimate ?? ''),
    notes: String(row.notes ?? ''),
    places: parsePlacesJson(row.places_json),
    updatedBy: row.updated_by === 'agent' ? 'agent' : 'user',
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapHotel(row: Record<string, unknown>): DayHotel {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    slot: row.slot === 'end' ? 'end' : 'start',
    localDate: String(row.local_date),
    localTimezone: normalizeTimezone(String(row.local_timezone ?? 'Asia/Tokyo')),
    localTime: String(row.local_time ?? ''),
    instantUtc:
      row.instant_utc === null || row.instant_utc === undefined ? null : Number(row.instant_utc),
    name: String(row.name),
    location: String(row.location ?? ''),
    address: String(row.address ?? ''),
    lat: row.lat === null || row.lat === undefined ? null : Number(row.lat),
    lng: row.lng === null || row.lng === undefined ? null : Number(row.lng),
    notes: String(row.notes ?? ''),
    updatedAt: String(row.updated_at),
  };
}

const SESSION_SELECT = `SELECT s.*, p.home_timezone AS home_timezone
  FROM sessions s JOIN projects p ON p.id = s.project_id`;

function mapSession(row: Record<string, unknown>): SessionState {
  let selectedNodes: string[] = [];
  try {
    const parsed = JSON.parse(String(row.selected_nodes_json ?? '[]'));
    if (Array.isArray(parsed)) selectedNodes = parsed.map(String);
  } catch {
    selectedNodes = [];
  }
  return {
    sessionId: String(row.session_id),
    projectId: String(row.project_id),
    // Effective viewing zone: the project's zone unless the user pinned another one.
    displayTimezone: normalizeTimezone(
      Number(row.display_tz_pinned) === 1
        ? String(row.display_timezone ?? '')
        : String(row.home_timezone ?? row.display_timezone ?? ''),
      String(row.home_timezone ?? 'Asia/Tokyo')
    ),
    displayTimezonePinned: Number(row.display_tz_pinned) === 1,
    hotelTzPolicy: row.hotel_tz_policy === 'pin-local' ? 'pin-local' : 'follow-tz',
    selectedNodes,
    activeBlockId: row.active_block_id ? String(row.active_block_id) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastUserSeenAt: String(row.last_user_seen_at),
    expiresAt: new Date(Number(row.expires_at)).toISOString(),
  };
}

function defaultThreeDates(tz: string): string[] {
  const start = getTodayDateStr(tz);
  return [start, addDaysIso(start, 1), addDaysIso(start, 2)];
}

// --- Sessions (child of exactly one project) ---

/** Returns a live (non-expired) session, or null if it does not exist or has expired. */
export function getSession(rawSessionId: string | undefined | null): SessionState | null {
  if (!isValidId(rawSessionId)) return null;
  const row = db
    .prepare(`${SESSION_SELECT} WHERE s.session_id = ?`)
    .get(rawSessionId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  if (Number(row.expires_at) <= Date.now()) return null;
  return mapSession(row);
}

export function createSession(projectId: string): SessionState {
  const proj = getProject(projectId);
  if (!proj) throw new Error(`Project "${projectId}" not found.`);
  const id = `sess_${crypto.randomBytes(16).toString('hex')}`;
  const tz = proj.homeTimezone;
  const now = nowIso();
  db.prepare(
    `INSERT INTO sessions (
       session_id, project_id, display_timezone, hotel_tz_policy,
       selected_nodes_json, active_block_id, created_at, updated_at, last_user_seen_at, expires_at
     ) VALUES (?, ?, ?, 'follow-tz', '[]', NULL, ?, ?, ?, ?)`
  ).run(id, proj.id, tz, now, now, now, Date.now() + SESSION_TTL_MS);
  return getSession(id)!;
}

/**
 * Marks the user as present: extends the session lifetime. Call ONLY for browser (user)
 * activity, never for MCP-only access. Returns false if the session is gone/expired.
 */
export function touchSession(sessionId: string): boolean {
  return renewSession(sessionId) !== 'gone';
}

/**
 * Like touchSession but tells the caller whether the lifetime was actually extended.
 * Writes are throttled: nothing is written unless at least a minute has been used up.
 */
export function renewSession(sessionId: string): 'renewed' | 'fresh' | 'gone' {
  const row = db
    .prepare('SELECT expires_at FROM sessions WHERE session_id = ?')
    .get(sessionId) as { expires_at: number } | undefined;
  const now = Date.now();
  if (!row || Number(row.expires_at) <= now) return 'gone';
  if (Number(row.expires_at) > now + SESSION_TTL_MS - 60_000) return 'fresh';
  db.prepare('UPDATE sessions SET last_user_seen_at = ?, expires_at = ? WHERE session_id = ?').run(
    nowIso(),
    now + SESSION_TTL_MS,
    sessionId
  );
  return 'renewed';
}

export function deleteSession(sessionId: string): void {
  db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
}

export function purgeExpiredSessions(): number {
  const res = db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  return Number(res.changes);
}

export function listProjectSessions(projectId: string): SessionState[] {
  const rows = db
    .prepare(`${SESSION_SELECT} WHERE s.project_id = ? AND s.expires_at > ?`)
    .all(projectId, Date.now()) as Record<string, unknown>[];
  return rows.map(mapSession);
}

export function updateSessionState(
  rawSessionId: string,
  patch: {
    displayTimezone?: string;
    hotelTzPolicy?: HotelTzPolicy;
    selectedNodes?: string[];
    activeBlockId?: string | null;
  }
): SessionState {
  const current = getSession(rawSessionId);
  if (!current) throw new Error('Session not found or expired.');
  const sessionId = current.sessionId;
  const projectId = current.projectId;
  let selectedNodes = current.selectedNodes;
  let activeBlockId = current.activeBlockId;
  let displayTimezone = current.displayTimezone;
  let pinned = current.displayTimezonePinned;
  const projectHomeTz = getProject(projectId)?.homeTimezone ?? current.displayTimezone;
  let hotelTzPolicy = current.hotelTzPolicy;

  if (patch.displayTimezone !== undefined) {
    const requested = normalizeTimezone(patch.displayTimezone, current.displayTimezone);
    // Choosing the project's own zone just means "follow the project" again.
    pinned = requested !== projectHomeTz;
    displayTimezone = requested;
  }
  if (patch.hotelTzPolicy !== undefined) {
    hotelTzPolicy = patch.hotelTzPolicy === 'pin-local' ? 'pin-local' : 'follow-tz';
  }
  if (patch.selectedNodes !== undefined) {
    const validBlockIds = new Set(listBlocks(projectId).map((b) => `blk:${b.id}`));
    const validHotelIds = new Set(listHotels(projectId).map((h) => `hotel:${h.id}`));
    const seen = new Set<string>();
    selectedNodes = [];
    for (const k of patch.selectedNodes) {
      const s = String(k).trim();
      if (s && !seen.has(s) && (validBlockIds.has(s) || validHotelIds.has(s))) {
        seen.add(s);
        selectedNodes.push(s);
      }
    }
  }
  if (patch.activeBlockId !== undefined) {
    if (patch.activeBlockId === null) {
      activeBlockId = null;
    } else {
      const blk = getBlock(patch.activeBlockId);
      if (!blk || blk.projectId !== projectId) {
        throw new Error(`Block "${patch.activeBlockId}" does not belong to this project.`);
      }
      activeBlockId = blk.id;
    }
  }

  db.prepare(
    `UPDATE sessions
     SET display_timezone = ?, display_tz_pinned = ?, hotel_tz_policy = ?, selected_nodes_json = ?, active_block_id = ?, updated_at = ?
     WHERE session_id = ?`
  ).run(displayTimezone, pinned ? 1 : 0, hotelTzPolicy, JSON.stringify(selectedNodes), activeBlockId, nowIso(), sessionId);

  return getSession(sessionId)!;
}

/** Drops a deleted block/hotel from every live session's selection of that project. */
function pruneSessionSelections(
  projectId: string,
  opts: { nodeKey: string; blockId?: string }
): void {
  for (const sess of listProjectSessions(projectId)) {
    const filtered = sess.selectedNodes.filter((k) => k !== opts.nodeKey);
    const nextActive = opts.blockId && sess.activeBlockId === opts.blockId ? null : sess.activeBlockId;
    if (filtered.length !== sess.selectedNodes.length || nextActive !== sess.activeBlockId) {
      db.prepare(
        `UPDATE sessions SET selected_nodes_json = ?, active_block_id = ?, updated_at = ? WHERE session_id = ?`
      ).run(JSON.stringify(filtered), nextActive, nowIso(), sess.sessionId);
    }
  }
}

/** Clears selection/focus in every live session of a project (after a wholesale plan change). */
function resetProjectSessions(projectId: string): void {
  // Sessions that follow the project's timezone pick up a changed project zone automatically.
  db.prepare(
    `UPDATE sessions SET selected_nodes_json = '[]', active_block_id = NULL, updated_at = ?
     WHERE project_id = ?`
  ).run(nowIso(), projectId);
}

/**
 * Claims a legacy `?session=<key>` URL: returns the projects it used to own and deletes the
 * key so it can never be used again.
 */
export function claimLegacySessionKey(
  rawKey: string
): { activeProjectId: string; projectIds: string[] } | null {
  if (!isValidId(rawKey)) return null;
  const row = db.prepare('SELECT * FROM legacy_session_keys WHERE old_key = ?').get(rawKey) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  db.prepare('DELETE FROM legacy_session_keys WHERE old_key = ?').run(rawKey);
  let projectIds: string[] = [];
  try {
    const parsed = JSON.parse(String(row.project_ids_json));
    if (Array.isArray(parsed)) projectIds = parsed.map(String);
  } catch {
    projectIds = [];
  }
  projectIds = projectIds.filter((id) => getProject(id));
  const active = String(row.active_project_id);
  if (!getProject(active)) {
    if (projectIds.length === 0) return null;
    return { activeProjectId: projectIds[0], projectIds };
  }
  return { activeProjectId: active, projectIds };
}

// --- Projects ---

export function getProject(id: string): Project | null {
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapProject(row) : null;
}

export function createProject(input: {
  name?: string;
  description?: string;
  homeTimezone?: string;
  startDate?: string;
  numDays?: number;
  dates?: string[];
  actor?: VersionActor;
  skipInitialVersion?: boolean;
}): Project {
  const id = crypto.randomUUID();
  const now = nowIso();
  const homeTimezone = normalizeTimezone(input.homeTimezone, 'Asia/Tokyo');
  let dates: string[] = [];

  if (input.dates && input.dates.length > 0) {
    dates = Array.from(new Set(input.dates.filter((d) => ISO_DATE_RE.test(d)))).sort();
  } else {
    const start =
      input.startDate && ISO_DATE_RE.test(input.startDate)
        ? input.startDate
        : getTodayDateStr(homeTimezone);
    const numDays = Math.max(1, Math.min(30, Math.round(input.numDays ?? 3)));
    for (let i = 0; i < numDays; i++) {
      dates.push(addDaysIso(start, i));
    }
  }
  if (dates.length === 0) dates = defaultThreeDates(homeTimezone);

  db.prepare(
    `INSERT INTO projects (id, name, description, home_timezone, dates_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.name?.trim() || 'Untitled Trip',
    input.description?.trim() ?? '',
    homeTimezone,
    JSON.stringify(dates),
    now,
    now
  );

  if (!input.skipInitialVersion) {
    recordProjectVersion(id, {
      actor: input.actor ?? 'user',
      action: input.actor === 'agent' ? 'mcp:create_project' : 'create_project',
      summary: `Created project "${input.name?.trim() || 'Untitled Trip'}"`,
    });
  }

  return getProject(id)!;
}

export function updateProject(
  id: string,
  patch: {
    name?: string;
    description?: string;
    homeTimezone?: string;
    dates?: string[];
  }
): Project | null {
  const current = getProject(id);
  if (!current) return null;

  const name = patch.name !== undefined ? patch.name.trim() || current.name : current.name;
  const description = patch.description !== undefined ? patch.description : current.description;
  const homeTimezone =
    patch.homeTimezone !== undefined
      ? normalizeTimezone(patch.homeTimezone, current.homeTimezone)
      : current.homeTimezone;
  let dates = current.dates;
  if (patch.dates !== undefined) {
    if (!Array.isArray(patch.dates)) {
      throw new Error('dates must be an array of YYYY-MM-DD strings.');
    }
    const cleaned = Array.from(new Set(patch.dates.filter((d) => ISO_DATE_RE.test(d)))).sort();
    if (cleaned.length > 0) dates = cleaned;
  }

  db.prepare(
    `UPDATE projects
     SET name = ?, description = ?, home_timezone = ?, dates_json = ?, updated_at = ?
     WHERE id = ?`
  ).run(name, description, homeTimezone, JSON.stringify(dates), nowIso(), id);

  // A session pinned to the zone the project just adopted is effectively following it again.
  if (homeTimezone !== current.homeTimezone) {
    db.prepare(
      'UPDATE sessions SET display_tz_pinned = 0 WHERE project_id = ? AND display_timezone = ?'
    ).run(id, homeTimezone);
  }

  return getProject(id);
}

export function deleteProject(projectId: string): boolean {
  const res = db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
  return Number(res.changes) > 0;
}

// --- Blocks (Activity & Transition) ---

export function listBlocks(projectId: string): TripBlock[] {
  const rows = db
    .prepare('SELECT * FROM blocks WHERE project_id = ? ORDER BY start_utc ASC, created_at ASC')
    .all(projectId) as Record<string, unknown>[];
  return rows.map(mapBlock);
}

export function getBlock(id: string): TripBlock | null {
  const row = db.prepare('SELECT * FROM blocks WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapBlock(row) : null;
}

export function createBlock(input: {
  projectId: string;
  kind?: BlockKind;
  startUtc: number;
  endUtc: number;
  topic: string;
  location?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
  category?: BlockCategory;
  travelMode?: TravelMode;
  durationText?: string;
  costEstimate?: string;
  notes?: string;
  places?: BlockPlace[];
  updatedBy?: 'user' | 'agent';
}): TripBlock {
  const proj = getProject(input.projectId);
  if (!proj) throw new Error(`Project "${input.projectId}" not found.`);
  if (typeof input.startUtc !== 'number' || !Number.isFinite(input.startUtc)) {
    throw new Error('startUtc must be a finite epoch millisecond timestamp.');
  }
  if (typeof input.endUtc !== 'number' || !Number.isFinite(input.endUtc)) {
    throw new Error('endUtc must be a finite epoch millisecond timestamp.');
  }

  const lat = validateCoord(input.lat, -90, 90, 'lat');
  const lng = validateCoord(input.lng, -180, 180, 'lng');
  const id = genId(input.kind === 'transition' ? 'tr' : 'blk');
  const now = nowIso();
  const startUtc = Math.round(input.startUtc);
  const endUtc = Math.max(startUtc + 15 * 60000, Math.round(input.endUtc));
  const kind: BlockKind = input.kind === 'transition' ? 'transition' : 'activity';

  db.prepare(
    `INSERT INTO blocks (
       id, project_id, kind, start_utc, end_utc, topic,
       location, address, lat, lng, category,
       travel_mode, duration_text, cost_estimate,
       notes, places_json, updated_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.projectId,
    kind,
    startUtc,
    endUtc,
    input.topic?.trim() || (kind === 'transition' ? 'Transition' : 'Untitled Block'),
    input.location?.trim() ?? '',
    input.address?.trim() ?? '',
    lat,
    lng,
    input.category ?? 'activity',
    input.travelMode ?? 'transit',
    input.durationText?.trim() ?? '',
    input.costEstimate?.trim() ?? '',
    input.notes ?? '',
    JSON.stringify(kind === 'activity' ? normalizePlaces(input.places) : []),
    input.updatedBy ?? 'user',
    now,
    now
  );

  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, input.projectId);
  return getBlock(id)!;
}

export function updateBlock(
  id: string,
  patch: {
    kind?: BlockKind;
    startUtc?: number;
    endUtc?: number;
    topic?: string;
    location?: string;
    address?: string;
    lat?: number | null;
    lng?: number | null;
    category?: BlockCategory;
    travelMode?: TravelMode;
    durationText?: string;
    costEstimate?: string;
    notes?: string;
    appendNotes?: string;
    /** Replace the whole ordered places list. */
    places?: BlockPlace[];
    /** Append to the existing places list. */
    addPlaces?: BlockPlace[];
    updatedBy?: 'user' | 'agent';
  }
): TripBlock | null {
  const current = getBlock(id);
  if (!current) return null;

  if (patch.startUtc !== undefined && (typeof patch.startUtc !== 'number' || !Number.isFinite(patch.startUtc))) {
    throw new Error('startUtc must be a finite epoch millisecond timestamp.');
  }
  if (patch.endUtc !== undefined && (typeof patch.endUtc !== 'number' || !Number.isFinite(patch.endUtc))) {
    throw new Error('endUtc must be a finite epoch millisecond timestamp.');
  }

  const lat = patch.lat !== undefined ? validateCoord(patch.lat, -90, 90, 'lat') : current.lat;
  const lng = patch.lng !== undefined ? validateCoord(patch.lng, -180, 180, 'lng') : current.lng;
  const startUtc = patch.startUtc !== undefined ? Math.round(patch.startUtc) : current.startUtc;
  const rawEnd = patch.endUtc !== undefined ? Math.round(patch.endUtc) : current.endUtc;
  const endUtc = Math.max(startUtc + 15 * 60000, rawEnd);

  let notes = patch.notes !== undefined ? patch.notes : current.notes;
  if (patch.appendNotes && patch.appendNotes.trim()) {
    notes = notes.trim()
      ? `${notes.trim()}\n\n${patch.appendNotes.trim()}`
      : patch.appendNotes.trim();
  }

  let places = current.places;
  if (patch.places !== undefined) {
    if (!Array.isArray(patch.places)) throw new Error('places must be an array.');
    places = normalizePlaces(patch.places);
  }
  if (patch.addPlaces !== undefined) {
    if (!Array.isArray(patch.addPlaces)) throw new Error('addPlaces must be an array.');
    places = normalizePlaces([...places, ...patch.addPlaces]);
  }
  const finalKind = patch.kind ?? current.kind;
  if (finalKind !== 'activity') places = [];

  const now = nowIso();
  db.prepare(
    `UPDATE blocks
     SET kind = ?, start_utc = ?, end_utc = ?, topic = ?,
         location = ?, address = ?, lat = ?, lng = ?, category = ?,
         travel_mode = ?, duration_text = ?, cost_estimate = ?,
         notes = ?, places_json = ?, updated_by = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    patch.kind ?? current.kind,
    startUtc,
    endUtc,
    patch.topic !== undefined ? patch.topic.trim() || current.topic : current.topic,
    patch.location !== undefined ? patch.location.trim() : current.location,
    patch.address !== undefined ? patch.address.trim() : current.address,
    lat,
    lng,
    patch.category ?? current.category,
    patch.travelMode ?? current.travelMode,
    patch.durationText !== undefined ? patch.durationText.trim() : current.durationText,
    patch.costEstimate !== undefined ? patch.costEstimate.trim() : current.costEstimate,
    notes,
    JSON.stringify(places),
    patch.updatedBy ?? current.updatedBy,
    now,
    id
  );

  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, current.projectId);
  return getBlock(id);
}

export function deleteBlock(id: string): { deleted: boolean; projectId?: string } {
  const existing = getBlock(id);
  if (!existing) return { deleted: false };

  db.prepare('DELETE FROM blocks WHERE id = ?').run(id);
  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(nowIso(), existing.projectId);
  pruneSessionSelections(existing.projectId, { nodeKey: `blk:${id}`, blockId: id });

  return { deleted: true, projectId: existing.projectId };
}

// --- Per-Day Optional Start / End Hotels ---

export function listHotels(projectId: string): DayHotel[] {
  const rows = db
    .prepare('SELECT * FROM day_hotels WHERE project_id = ? ORDER BY local_date ASC, slot ASC')
    .all(projectId) as Record<string, unknown>[];
  return rows.map(mapHotel);
}

export function getHotel(id: string): DayHotel | null {
  const row = db.prepare('SELECT * FROM day_hotels WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapHotel(row) : null;
}

export function upsertDayHotel(input: {
  projectId: string;
  slot: HotelSlot;
  localDate: string;
  localTimezone?: string;
  localTime?: string;
  name: string;
  location?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
  notes?: string;
}): DayHotel {
  const proj = getProject(input.projectId);
  if (!proj) throw new Error(`Project "${input.projectId}" not found.`);
  assertIsoDate(input.localDate);
  const name = String(input.name ?? '').trim();
  if (!name) throw new Error('Hotel name is required.');

  const lat = validateCoord(input.lat, -90, 90, 'lat');
  const lng = validateCoord(input.lng, -180, 180, 'lng');
  const slot: HotelSlot = input.slot === 'end' ? 'end' : 'start';
  const localTimezone = normalizeTimezone(input.localTimezone, proj.homeTimezone);
  const localTime = (input.localTime ?? '').trim();
  const instantUtc = localTime
    ? zonedLocalToUtcMs(input.localDate, parseTimeToMinutes(localTime), localTimezone)
    : null;

  const existing = db
    .prepare('SELECT id FROM day_hotels WHERE project_id = ? AND slot = ? AND local_date = ?')
    .get(input.projectId, slot, input.localDate) as { id: string } | undefined;

  const id = existing?.id ?? genId('htl');
  const now = nowIso();

  db.prepare(
    `INSERT INTO day_hotels (
       id, project_id, slot, local_date, local_timezone, local_time, instant_utc,
       name, location, address, lat, lng, notes, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, slot, local_date) DO UPDATE SET
       local_timezone = excluded.local_timezone,
       local_time = excluded.local_time,
       instant_utc = excluded.instant_utc,
       name = excluded.name,
       location = excluded.location,
       address = excluded.address,
       lat = excluded.lat,
       lng = excluded.lng,
       notes = excluded.notes,
       updated_at = excluded.updated_at`
  ).run(
    id,
    input.projectId,
    slot,
    input.localDate,
    localTimezone,
    localTime,
    instantUtc,
    name,
    input.location?.trim() || name,
    input.address?.trim() ?? '',
    lat,
    lng,
    input.notes ?? '',
    now
  );

  if (!proj.dates.includes(input.localDate)) {
    updateProject(proj.id, { dates: [...proj.dates, input.localDate] });
  } else {
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, input.projectId);
  }

  return getHotel(id)!;
}

export function deleteDayHotel(id: string): { deleted: boolean; projectId?: string } {
  const existing = getHotel(id);
  if (!existing) return { deleted: false };

  db.prepare('DELETE FROM day_hotels WHERE id = ?').run(id);
  pruneSessionSelections(existing.projectId, { nodeKey: `hotel:${id}` });
  return { deleted: true, projectId: existing.projectId };
}

export function replaceProjectPlan(
  projectId: string,
  plan: {
    name?: string;
    description?: string;
    homeTimezone?: string;
    dates?: string[];
    clearExisting?: boolean;
    actor?: VersionActor;
    hotels?: Array<{
      slot: HotelSlot;
      localDate: string;
      localTimezone?: string;
      localTime?: string;
      name: string;
      location?: string;
      address?: string;
      lat?: number | null;
      lng?: number | null;
      notes?: string;
    }>;
    blocks: Array<{
      kind?: BlockKind;
      startUtc: number;
      endUtc: number;
      topic: string;
      location?: string;
      address?: string;
      lat?: number | null;
      lng?: number | null;
      category?: BlockCategory;
      travelMode?: TravelMode;
      durationText?: string;
      costEstimate?: string;
      notes?: string;
      places?: BlockPlace[];
    }>;
  }
): { project: Project; blocks: TripBlock[]; hotels: DayHotel[] } {
  const existing = getProject(projectId);
  if (!existing) throw new Error(`Project "${projectId}" not found.`);
  if (!Array.isArray(plan?.blocks)) {
    throw new Error('plan.blocks must be an array.');
  }

  const actor: VersionActor = plan.actor ?? 'agent';
  // Capture baseline before bulk plan replacement if project has no versions yet
  ensureBaselineVersion(projectId);

  db.exec('BEGIN');
  try {
    updateProject(projectId, {
      name: plan.name,
      description: plan.description,
      homeTimezone: plan.homeTimezone,
      dates: plan.dates,
    });

    if (plan.clearExisting !== false) {
      db.prepare('DELETE FROM blocks WHERE project_id = ?').run(projectId);
      if (plan.hotels) {
        db.prepare('DELETE FROM day_hotels WHERE project_id = ?').run(projectId);
      }
    }

    if (plan.hotels) {
      for (const h of plan.hotels) {
        upsertDayHotel({ projectId, ...h });
      }
    }

    for (const b of plan.blocks) {
      createBlock({ projectId, ...b, updatedBy: actor });
    }

    const updatedProj = getProject(projectId)!;
    recordProjectVersion(projectId, {
      actor,
      action: actor === 'agent' ? 'mcp:build_full_plan' : 'replace_plan',
      summary: `Built full plan "${updatedProj.name}" (${listBlocks(projectId).length} blocks, ${listHotels(projectId).length} hotels)`,
    });

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const updatedProj = getProject(projectId)!;
  if (plan.homeTimezone || plan.clearExisting !== false) {
    resetProjectSessions(projectId);
  }

  return {
    project: updatedProj,
    blocks: listBlocks(projectId),
    hotels: listHotels(projectId),
  };
}

// --- Versioning & Edit History ---

function buildProjectVersionSnapshot(projectId: string): ProjectVersionSnapshot {
  const proj = getProject(projectId);
  if (!proj) throw new Error(`Project "${projectId}" not found.`);
  return {
    project: {
      name: proj.name,
      description: proj.description,
      homeTimezone: proj.homeTimezone,
      dates: proj.dates,
    },
    blocks: listBlocks(projectId),
    hotels: listHotels(projectId),
  };
}

function mapVersionSummary(row: Record<string, unknown>): ProjectVersionSummary {
  let diff: VersionDiff = {
    addedCount: 0,
    modifiedCount: 0,
    removedCount: 0,
    projectChanges: [],
    blocks: [],
    hotels: [],
  };
  let touchedBlockIds: string[] = [];
  try {
    diff = JSON.parse(String(row.diff_json ?? '{}')) as VersionDiff;
  } catch {
    // fallback
  }
  try {
    const parsed = JSON.parse(String(row.touched_blocks_json ?? '[]'));
    if (Array.isArray(parsed)) touchedBlockIds = parsed.map(String);
  } catch {
    // fallback
  }

  return {
    id: String(row.id),
    projectId: String(row.project_id),
    versionNum: Number(row.version_num),
    actor: row.actor === 'agent' ? 'agent' : 'user',
    action: String(row.action),
    summary: String(row.summary ?? ''),
    checkpointName: row.checkpoint_name ? String(row.checkpoint_name) : null,
    addedCount: Number(diff.addedCount ?? 0),
    modifiedCount: Number(diff.modifiedCount ?? 0),
    removedCount: Number(diff.removedCount ?? 0),
    touchedBlockIds,
    createdAt: String(row.created_at),
  };
}

function mapVersionDetail(row: Record<string, unknown>): ProjectVersionDetail {
  const base = mapVersionSummary(row);
  const snapshot = JSON.parse(String(row.snapshot_json)) as ProjectVersionSnapshot;
  const diff = JSON.parse(String(row.diff_json)) as VersionDiff;
  return {
    ...base,
    snapshot,
    diff,
  };
}

function getLatestVersionRow(projectId: string): Record<string, unknown> | undefined {
  return db
    .prepare(
      'SELECT * FROM project_versions WHERE project_id = ? ORDER BY version_num DESC LIMIT 1'
    )
    .get(projectId) as Record<string, unknown> | undefined;
}

export function ensureBaselineVersion(projectId: string): ProjectVersionSummary | null {
  const proj = getProject(projectId);
  if (!proj) return null;
  const latest = getLatestVersionRow(projectId);
  if (latest) return mapVersionSummary(latest);

  const snapshot = buildProjectVersionSnapshot(projectId);
  const diff = computeVersionDiff(null, snapshot);
  const id = genId('ver');
  const now = nowIso();
  const touched = diff.blocks.map((b) => b.id);
  const inferredActor: VersionActor = snapshot.blocks.some((b) => b.updatedBy === 'agent')
    ? 'agent'
    : 'user';

  db.prepare(
    `INSERT INTO project_versions (
       id, project_id, version_num, actor, action, summary, checkpoint_name,
       snapshot_json, diff_json, touched_blocks_json, created_at
     ) VALUES (?, ?, 1, ?, 'initial_snapshot', ?, NULL, ?, ?, ?, ?)`
  ).run(
    id,
    projectId,
    inferredActor,
    snapshot.blocks.length > 0
      ? `Initial snapshot (${snapshot.blocks.length} blocks, ${snapshot.hotels.length} hotels)`
      : `Created project "${proj.name}"`,
    JSON.stringify(snapshot),
    JSON.stringify(diff),
    JSON.stringify(touched),
    now
  );

  return mapVersionSummary(getLatestVersionRow(projectId)!);
}

export function recordProjectVersion(
  projectId: string,
  opts: {
    actor: VersionActor;
    action: string;
    summary?: string;
    checkpointName?: string | null;
  }
): ProjectVersionSummary {
  const prevRow = getLatestVersionRow(projectId);
  const prevSnap = prevRow
    ? (JSON.parse(String(prevRow.snapshot_json)) as ProjectVersionSnapshot)
    : null;
  const nextNum = prevRow ? Number(prevRow.version_num) + 1 : 1;

  const snapshot = buildProjectVersionSnapshot(projectId);
  const diff = computeVersionDiff(prevSnap, snapshot);
  const summary = opts.summary?.trim() || summarizeVersionDiff(opts.action, diff);
  const touchedBlockIds = diff.blocks.map((b) => b.id);
  const id = genId('ver');
  const now = nowIso();

  db.prepare(
    `INSERT INTO project_versions (
       id, project_id, version_num, actor, action, summary, checkpoint_name,
       snapshot_json, diff_json, touched_blocks_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    projectId,
    nextNum,
    opts.actor,
    opts.action,
    summary,
    opts.checkpointName ?? null,
    JSON.stringify(snapshot),
    JSON.stringify(diff),
    JSON.stringify(touchedBlockIds),
    now
  );

  return mapVersionSummary(
    db.prepare('SELECT * FROM project_versions WHERE id = ?').get(id) as Record<string, unknown>
  );
}

export function listProjectVersions(
  projectId: string,
  filters?: {
    actor?: VersionActor;
    blockId?: string;
    checkpointsOnly?: boolean;
    limit?: number;
  }
): ProjectVersionSummary[] {
  ensureBaselineVersion(projectId);
  const rows = db
    .prepare('SELECT * FROM project_versions WHERE project_id = ? ORDER BY version_num DESC')
    .all(projectId) as Record<string, unknown>[];

  let list = rows.map(mapVersionSummary);
  if (filters?.actor) {
    list = list.filter((v) => v.actor === filters.actor);
  }
  if (filters?.checkpointsOnly) {
    list = list.filter((v) => Boolean(v.checkpointName));
  }
  if (filters?.blockId) {
    list = list.filter((v) => v.touchedBlockIds.includes(filters.blockId!));
  }
  if (filters?.limit && filters.limit > 0) {
    list = list.slice(0, filters.limit);
  }
  return list;
}

export function getProjectVersion(
  projectId: string,
  versionId: string
): ProjectVersionDetail | null {
  ensureBaselineVersion(projectId);
  const row = db
    .prepare('SELECT * FROM project_versions WHERE id = ? AND project_id = ?')
    .get(versionId, projectId) as Record<string, unknown> | undefined;
  return row ? mapVersionDetail(row) : null;
}

export function saveProjectCheckpoint(
  projectId: string,
  input: {
    checkpointName: string | null;
    versionId?: string;
    actor?: VersionActor;
  }
): ProjectVersionSummary {
  ensureBaselineVersion(projectId);
  const cleanedName = input.checkpointName?.trim() ? input.checkpointName.trim().slice(0, 80) : null;

  const targetRow = input.versionId
    ? (db
        .prepare('SELECT * FROM project_versions WHERE id = ? AND project_id = ?')
        .get(input.versionId, projectId) as Record<string, unknown> | undefined)
    : getLatestVersionRow(projectId);

  if (!targetRow) {
    throw new Error('Target version not found.');
  }

  db.prepare('UPDATE project_versions SET checkpoint_name = ? WHERE id = ?').run(
    cleanedName,
    String(targetRow.id)
  );

  return mapVersionSummary(
    db.prepare('SELECT * FROM project_versions WHERE id = ?').get(String(targetRow.id)) as Record<
      string,
      unknown
    >
  );
}

export function restoreProjectVersion(
  projectId: string,
  versionId: string,
  actor: VersionActor = 'user',
  actionOverride?: 'restore_version' | 'undo' | 'redo'
): { restoredVersion: ProjectVersionSummary; newVersion: ProjectVersionSummary } {
  const target = getProjectVersion(projectId, versionId);
  if (!target) {
    throw new Error(`Version "${versionId}" not found for project "${projectId}".`);
  }

  const snap = target.snapshot;
  const now = nowIso();
  let newVersion: ProjectVersionSummary;

  db.exec('BEGIN');
  try {
    db.prepare(
      `UPDATE projects
       SET name = ?, description = ?, home_timezone = ?, dates_json = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      snap.project.name,
      snap.project.description,
      snap.project.homeTimezone,
      JSON.stringify(snap.project.dates),
      now,
      projectId
    );

    db.prepare('DELETE FROM blocks WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM day_hotels WHERE project_id = ?').run(projectId);

    const insertBlock = db.prepare(
      `INSERT INTO blocks (
         id, project_id, kind, start_utc, end_utc, topic,
         location, address, lat, lng, category,
         travel_mode, duration_text, cost_estimate,
         notes, places_json, updated_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const b of snap.blocks) {
      insertBlock.run(
        b.id,
        projectId,
        b.kind,
        b.startUtc,
        b.endUtc,
        b.topic,
        b.location,
        b.address,
        b.lat,
        b.lng,
        b.category,
        b.travelMode,
        b.durationText,
        b.costEstimate,
        b.notes,
        JSON.stringify(normalizePlaces(b.places)),
        b.updatedBy,
        b.createdAt,
        b.updatedAt
      );
    }

    const insertHotel = db.prepare(
      `INSERT INTO day_hotels (
         id, project_id, slot, local_date, local_timezone, local_time, instant_utc,
         name, location, address, lat, lng, notes, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const h of snap.hotels) {
      insertHotel.run(
        h.id,
        projectId,
        h.slot,
        h.localDate,
        h.localTimezone,
        h.localTime,
        h.instantUtc,
        h.name,
        h.location,
        h.address,
        h.lat,
        h.lng,
        h.notes,
        h.updatedAt
      );
    }

    // Non-destructive restore: appends a brand-new version atomically inside the same transaction
    const resolvedAction =
      actor === 'agent'
        ? 'mcp:restore_version'
        : actionOverride === 'undo' || actionOverride === 'redo'
          ? actionOverride
          : 'restore_version';
    const summaryPrefix =
      resolvedAction === 'undo'
        ? `Undid to v${target.versionNum}`
        : resolvedAction === 'redo'
          ? `Redid to v${target.versionNum}`
          : `Restored from v${target.versionNum}`;
    newVersion = recordProjectVersion(projectId, {
      actor,
      action: resolvedAction,
      summary: `${summaryPrefix}${target.checkpointName ? ` (${target.checkpointName})` : ''}`,
    });

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const proj = getProject(projectId)!;
  resetProjectSessions(projectId);

  return { restoredVersion: target, newVersion };
}

export function branchProjectFromVersion(
  sourceProjectId: string,
  versionId: string,
  newName?: string
): Project {
  const srcProj = getProject(sourceProjectId);
  if (!srcProj) {
    throw new Error('Source project not found.');
  }
  const target = getProjectVersion(sourceProjectId, versionId);
  if (!target) {
    throw new Error('Source version not found.');
  }

  const snap = target.snapshot;
  const branchName =
    newName?.trim() || `${snap.project.name} (from v${target.versionNum})`;

  const now = nowIso();
  let branchedId: string;

  db.exec('BEGIN');
  try {
    const branched = createProject({
      name: branchName,
      description: snap.project.description,
      homeTimezone: snap.project.homeTimezone,
      dates: snap.project.dates,
      skipInitialVersion: true,
    });
    branchedId = branched.id;

    for (const b of snap.blocks) {
      createBlock({
        projectId: branched.id,
        kind: b.kind,
        startUtc: b.startUtc,
        endUtc: b.endUtc,
        topic: b.topic,
        location: b.location,
        address: b.address,
        lat: b.lat,
        lng: b.lng,
        category: b.category,
        travelMode: b.travelMode,
        durationText: b.durationText,
        costEstimate: b.costEstimate,
        notes: b.notes,
        places: b.places,
        updatedBy: b.updatedBy,
      });
    }
    for (const h of snap.hotels) {
      upsertDayHotel({
        projectId: branched.id,
        slot: h.slot,
        localDate: h.localDate,
        localTimezone: h.localTimezone,
        localTime: h.localTime,
        name: h.name,
        location: h.location,
        address: h.address,
        lat: h.lat,
        lng: h.lng,
        notes: h.notes,
      });
    }
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, branched.id);

    recordProjectVersion(branched.id, {
      actor: 'user',
      action: 'branch_version',
      summary: `Branched from "${srcProj.name}" v${target.versionNum}`,
      checkpointName: `Branched from v${target.versionNum}`,
    });

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return getProject(branchedId)!;
}

export function getSnapshot(sessionId: string): AppSnapshot {
  const session = getSession(sessionId);
  if (!session) throw new Error('Session not found or expired.');
  const project = getProject(session.projectId);
  if (!project) throw new Error('Project not found.');
  const blocks = listBlocks(project.id);
  const hotels = listHotels(project.id);
  const latestVer = ensureBaselineVersion(project.id);
  return {
    session,
    project,
    blocks,
    hotels,
    currentVersionNum: latestVer?.versionNum ?? 1,
    latestVersionActor: latestVer?.actor ?? null,
    latestVersionAt: latestVer?.createdAt ?? null,
  };
}

const MAX_SNAPSHOT_BASE64_LEN = 4_000_000;
const MAX_DRAWING_STROKES = 100;
const MAX_POINTS_PER_STROKE = 2000;
const SAFE_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

function sniffSnapshotMimeType(b64: string): 'image/png' | 'image/jpeg' | null {
  try {
    const header = Buffer.from(b64.slice(0, 16), 'base64');
    if (header.length >= 8 && header.subarray(0, 8).equals(PNG_MAGIC)) {
      return 'image/png';
    }
    if (header.length >= 3 && header.subarray(0, 3).equals(JPEG_MAGIC)) {
      return 'image/jpeg';
    }
    return null;
  } catch {
    return null;
  }
}

function detectSnapshotMimeType(b64: string): 'image/png' | 'image/jpeg' | null {
  if (!b64 || b64.length > MAX_SNAPSHOT_BASE64_LEN || !/^[A-Za-z0-9+/=]+$/.test(b64)) {
    return null;
  }
  return sniffSnapshotMimeType(b64);
}

function requireFiniteCoord(val: unknown, min: number, max: number, field: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`Invalid ${field}: expected finite number.`);
  }
  const checked = validateCoord(val, min, max, field);
  if (checked === null) {
    throw new Error(`Invalid ${field}: out of range.`);
  }
  return checked;
}

function sanitizeDrawings(raw: unknown): MapDrawingStroke[] {
  if (!Array.isArray(raw)) return [];
  const out: MapDrawingStroke[] = [];
  for (const item of raw.slice(0, MAX_DRAWING_STROKES)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim().slice(0, 64)
        : genId('strk');
    const color =
      typeof obj.color === 'string' && SAFE_COLOR_RE.test(obj.color.trim())
        ? obj.color.trim()
        : '#ef4444';
    if (!Array.isArray(obj.points)) continue;
    const pts: Array<[number, number]> = [];
    for (const pt of obj.points.slice(0, MAX_POINTS_PER_STROKE)) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      const lat = Number(pt[0]);
      const lng = Number(pt[1]);
      if (
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        lat >= -90 &&
        lat <= 90 &&
        lng >= -180 &&
        lng <= 180
      ) {
        pts.push([Number(lat.toFixed(6)), Number(lng.toFixed(6))]);
      }
    }
    if (pts.length >= 2) {
      out.push({ id, color, points: pts });
    }
  }
  return out;
}

export function upsertSessionMapSnapshot(
  rawSessionId: string,
  input: {
    imageBase64: string;
    width: number;
    height: number;
    zoom: number;
    center: { lat: number; lng: number };
    bounds: MapViewportBounds;
    drawings: MapDrawingStroke[];
  }
): MapSnapshotRecord {
  const session = getSession(rawSessionId);
  if (!session) throw new Error('Session not found or expired.');
  const proj = getProject(session.projectId);
  if (!proj) throw new Error('Project not found.');

  const rawB64 = String(input.imageBase64 ?? '')
    .trim()
    .replace(/^data:image\/(png|jpeg|jpg);base64,/i, '')
    .trim();
  const mimeType = detectSnapshotMimeType(rawB64);
  if (!mimeType) {
    throw new Error('Invalid or oversized PNG/JPEG snapshot payload.');
  }

  const width = Math.max(1, Math.min(4096, Math.round(Number(input.width) || 0)));
  const height = Math.max(1, Math.min(4096, Math.round(Number(input.height) || 0)));
  const zoom = Number.isFinite(Number(input.zoom)) ? Number(input.zoom) : 12;

  const cLat = requireFiniteCoord(input.center?.lat, -90, 90, 'center.lat');
  const cLng = requireFiniteCoord(input.center?.lng, -180, 180, 'center.lng');
  const north = requireFiniteCoord(input.bounds?.north, -90, 90, 'bounds.north');
  const south = requireFiniteCoord(input.bounds?.south, -90, 90, 'bounds.south');
  const east = requireFiniteCoord(input.bounds?.east, -180, 180, 'bounds.east');
  const west = requireFiniteCoord(input.bounds?.west, -180, 180, 'bounds.west');

  const center = { lat: cLat, lng: cLng };
  const bounds: MapViewportBounds = { north, south, east, west };
  const drawings = sanitizeDrawings(input.drawings);
  const now = nowIso();

  db.prepare(
    `INSERT INTO session_map_snapshots (
       session_id, project_id, image_base64, width, height, zoom,
       center_json, bounds_json, drawings_json, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       project_id = excluded.project_id,
       image_base64 = excluded.image_base64,
       width = excluded.width,
       height = excluded.height,
       zoom = excluded.zoom,
       center_json = excluded.center_json,
       bounds_json = excluded.bounds_json,
       drawings_json = excluded.drawings_json,
       updated_at = excluded.updated_at`
  ).run(
    session.sessionId,
    proj.id,
    rawB64,
    width,
    height,
    zoom,
    JSON.stringify(center),
    JSON.stringify(bounds),
    JSON.stringify(drawings),
    now
  );

  return {
    sessionId: session.sessionId,
    projectId: proj.id,
    imageBase64: rawB64,
    mimeType,
    width,
    height,
    zoom,
    center,
    bounds,
    drawings,
    updatedAt: now,
  };
}

export function getSessionMapSnapshot(rawSessionId: string): MapSnapshotRecord | null {
  const row = db
    .prepare('SELECT * FROM session_map_snapshots WHERE session_id = ?')
    .get(rawSessionId) as Record<string, unknown> | undefined;
  if (!row) return null;

  let center = { lat: 35.6812, lng: 139.7671 };
  let bounds: MapViewportBounds = { north: 35.75, south: 35.6, east: 139.85, west: 139.68 };
  let drawings: MapDrawingStroke[] = [];
  try {
    center = JSON.parse(String(row.center_json));
  } catch {
    // ignore
  }
  try {
    bounds = JSON.parse(String(row.bounds_json));
  } catch {
    // ignore
  }
  try {
    drawings = sanitizeDrawings(JSON.parse(String(row.drawings_json ?? '[]')));
  } catch {
    // ignore
  }

  const imageBase64 = String(row.image_base64);
  const mimeType = sniffSnapshotMimeType(imageBase64) ?? 'image/png';

  return {
    sessionId: String(row.session_id),
    projectId: String(row.project_id),
    imageBase64,
    mimeType,
    width: Number(row.width),
    height: Number(row.height),
    zoom: Number(row.zoom),
    center,
    bounds,
    drawings,
    updatedAt: String(row.updated_at),
  };
}

export function closeDatabase(): void {
  try {
    db.close();
  } catch {
    // ignore if already closed
  }
}

export { DATA_DIR, DB_PATH };
