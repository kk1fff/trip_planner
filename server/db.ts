import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  AppSnapshot,
  BlockCategory,
  BlockKind,
  DayHotel,
  HotelSlot,
  HotelTzPolicy,
  Project,
  SessionState,
  TravelMode,
  TripBlock,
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

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'trip_planner.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    active_project_id TEXT,
    display_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo',
    hotel_tz_policy TEXT NOT NULL DEFAULT 'follow-tz',
    selected_nodes_json TEXT NOT NULL DEFAULT '[]',
    active_block_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    home_timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo',
    dates_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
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

  CREATE INDEX IF NOT EXISTS idx_projects_session ON projects(session_id);
  CREATE INDEX IF NOT EXISTS idx_blocks_project_start ON blocks(project_id, start_utc);
  CREATE INDEX IF NOT EXISTS idx_hotels_project ON day_hotels(project_id);
`);

function nowIso(): string {
  return new Date().toISOString();
}

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function sanitizeSessionId(raw: string | undefined | null): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 64);
  return cleaned || `sess_${crypto.randomBytes(16).toString('hex')}`;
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
    sessionId: String(row.session_id),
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
    activeProjectId: String(row.active_project_id ?? ''),
    displayTimezone: normalizeTimezone(String(row.display_timezone ?? 'Asia/Tokyo')),
    hotelTzPolicy: row.hotel_tz_policy === 'pin-local' ? 'pin-local' : 'follow-tz',
    selectedNodes,
    activeBlockId: row.active_block_id ? String(row.active_block_id) : null,
    updatedAt: String(row.updated_at),
  };
}

function defaultThreeDates(tz: string): string[] {
  const start = getTodayDateStr(tz);
  return [start, addDaysIso(start, 1), addDaysIso(start, 2)];
}

export function ensureSession(rawSessionId: string, preferredTz = 'Asia/Tokyo'): SessionState {
  const sessionId = sanitizeSessionId(rawSessionId);
  const existing = db
    .prepare('SELECT * FROM sessions WHERE session_id = ?')
    .get(sessionId) as Record<string, unknown> | undefined;

  if (!existing) {
    const tz = normalizeTimezone(preferredTz, 'Asia/Tokyo');
    const now = nowIso();
    db.prepare(
      `INSERT INTO sessions (
         session_id, active_project_id, display_timezone, hotel_tz_policy,
         selected_nodes_json, active_block_id, created_at, updated_at
       ) VALUES (?, NULL, ?, 'follow-tz', '[]', NULL, ?, ?)`
    ).run(sessionId, tz, now, now);

    const blank = createProject(sessionId, {
      name: 'Untitled Trip',
      description: 'Blank trip plan — add blocks manually or paste your Session Key to an MCP agent.',
      homeTimezone: tz,
      dates: defaultThreeDates(tz),
      switchTo: true,
    });

    db.prepare('UPDATE sessions SET active_project_id = ?, updated_at = ? WHERE session_id = ?').run(
      blank.id,
      nowIso(),
      sessionId
    );
  }

  let sess = mapSession(
    db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as Record<string, unknown>
  );

  const projects = listProjects(sessionId);
  if (!sess.activeProjectId || !projects.some((p) => p.id === sess.activeProjectId)) {
    const fallback =
      projects[0] ??
      createProject(sessionId, {
        name: 'Untitled Trip',
        description: 'Blank trip plan.',
        homeTimezone: sess.displayTimezone,
        dates: defaultThreeDates(sess.displayTimezone),
        switchTo: true,
      });
    db.prepare(
      `UPDATE sessions
       SET active_project_id = ?, selected_nodes_json = '[]', active_block_id = NULL, updated_at = ?
       WHERE session_id = ?`
    ).run(fallback.id, nowIso(), sessionId);
    sess = mapSession(
      db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as Record<string, unknown>
    );
  }

  return sess;
}

export function updateSessionState(
  rawSessionId: string,
  patch: {
    activeProjectId?: string;
    displayTimezone?: string;
    hotelTzPolicy?: HotelTzPolicy;
    selectedNodes?: string[];
    activeBlockId?: string | null;
  }
): SessionState {
  const current = ensureSession(rawSessionId);
  const sessionId = current.sessionId;
  let activeProjectId = current.activeProjectId;
  let selectedNodes = current.selectedNodes;
  let activeBlockId = current.activeBlockId;
  let displayTimezone = current.displayTimezone;
  let hotelTzPolicy = current.hotelTzPolicy;

  if (patch.activeProjectId && patch.activeProjectId !== current.activeProjectId) {
    const proj = getProject(patch.activeProjectId);
    if (!proj || proj.sessionId !== sessionId) {
      throw new Error(`Project "${patch.activeProjectId}" not found in session "${sessionId}".`);
    }
    activeProjectId = proj.id;
    selectedNodes = [];
    activeBlockId = null;
    if (!patch.displayTimezone) {
      displayTimezone = proj.homeTimezone;
    }
  }

  if (patch.displayTimezone !== undefined) {
    displayTimezone = normalizeTimezone(patch.displayTimezone, current.displayTimezone);
  }
  if (patch.hotelTzPolicy !== undefined) {
    hotelTzPolicy = patch.hotelTzPolicy === 'pin-local' ? 'pin-local' : 'follow-tz';
  }
  if (patch.selectedNodes !== undefined) {
    const validBlockIds = new Set(listBlocks(activeProjectId).map((b) => `blk:${b.id}`));
    const validHotelIds = new Set(listHotels(activeProjectId).map((h) => `hotel:${h.id}`));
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
      if (!blk || blk.projectId !== activeProjectId) {
        throw new Error(`Block "${patch.activeBlockId}" does not belong to the active project.`);
      }
      activeBlockId = blk.id;
    }
  }

  db.prepare(
    `UPDATE sessions
     SET active_project_id = ?, display_timezone = ?, hotel_tz_policy = ?,
         selected_nodes_json = ?, active_block_id = ?, updated_at = ?
     WHERE session_id = ?`
  ).run(
    activeProjectId,
    displayTimezone,
    hotelTzPolicy,
    JSON.stringify(selectedNodes),
    activeBlockId,
    nowIso(),
    sessionId
  );

  return ensureSession(sessionId);
}

// --- Projects ---

export function listProjects(rawSessionId: string): Project[] {
  const sessionId = sanitizeSessionId(rawSessionId);
  const rows = db
    .prepare('SELECT * FROM projects WHERE session_id = ? ORDER BY updated_at DESC, created_at DESC')
    .all(sessionId) as Record<string, unknown>[];
  return rows.map(mapProject);
}

export function getProject(id: string): Project | null {
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapProject(row) : null;
}

export function createProject(
  rawSessionId: string,
  input: {
    name?: string;
    description?: string;
    homeTimezone?: string;
    startDate?: string;
    numDays?: number;
    dates?: string[];
    switchTo?: boolean;
  }
): Project {
  const sessionId = sanitizeSessionId(rawSessionId);
  const sessExists = db
    .prepare('SELECT session_id FROM sessions WHERE session_id = ?')
    .get(sessionId);
  if (!sessExists) {
    const tz = normalizeTimezone(input.homeTimezone, 'Asia/Tokyo');
    const now = nowIso();
    db.prepare(
      `INSERT INTO sessions (session_id, active_project_id, display_timezone, hotel_tz_policy, selected_nodes_json, active_block_id, created_at, updated_at)
       VALUES (?, NULL, ?, 'follow-tz', '[]', NULL, ?, ?)`
    ).run(sessionId, tz, now, now);
  }

  const id = genId('proj');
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
    `INSERT INTO projects (id, session_id, name, description, home_timezone, dates_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    sessionId,
    input.name?.trim() || 'Untitled Trip',
    input.description?.trim() ?? '',
    homeTimezone,
    JSON.stringify(dates),
    now,
    now
  );

  if (input.switchTo !== false) {
    db.prepare(
      `UPDATE sessions
       SET active_project_id = ?, display_timezone = ?, selected_nodes_json = '[]', active_block_id = NULL, updated_at = ?
       WHERE session_id = ?`
    ).run(id, homeTimezone, now, sessionId);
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

  return getProject(id);
}

export function deleteProject(rawSessionId: string, projectId: string): boolean {
  const sessionId = sanitizeSessionId(rawSessionId);
  const proj = getProject(projectId);
  if (!proj || proj.sessionId !== sessionId) return false;

  const sess = ensureSession(sessionId);
  const wasActive = sess.activeProjectId === projectId;

  db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
  if (wasActive) {
    db.prepare(
      `UPDATE sessions
       SET active_project_id = NULL, selected_nodes_json = '[]', active_block_id = NULL, updated_at = ?
       WHERE session_id = ?`
    ).run(nowIso(), sessionId);
  }
  ensureSession(sessionId);
  return true;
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
       notes, updated_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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

  const now = nowIso();
  db.prepare(
    `UPDATE blocks
     SET kind = ?, start_utc = ?, end_utc = ?, topic = ?,
         location = ?, address = ?, lat = ?, lng = ?, category = ?,
         travel_mode = ?, duration_text = ?, cost_estimate = ?,
         notes = ?, updated_by = ?, updated_at = ?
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
    patch.updatedBy ?? current.updatedBy,
    now,
    id
  );

  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, current.projectId);
  return getBlock(id);
}

export function deleteBlock(id: string): { deleted: boolean; projectId?: string; sessionId?: string } {
  const existing = getBlock(id);
  if (!existing) return { deleted: false };
  const proj = getProject(existing.projectId);

  db.prepare('DELETE FROM blocks WHERE id = ?').run(id);
  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(nowIso(), existing.projectId);

  if (proj) {
    const sess = ensureSession(proj.sessionId);
    const filteredNodes = sess.selectedNodes.filter((k) => k !== `blk:${id}`);
    const nextActive = sess.activeBlockId === id ? null : sess.activeBlockId;
    if (filteredNodes.length !== sess.selectedNodes.length || nextActive !== sess.activeBlockId) {
      updateSessionState(proj.sessionId, {
        selectedNodes: filteredNodes,
        activeBlockId: nextActive,
      });
    }
  }

  return { deleted: true, projectId: existing.projectId, sessionId: proj?.sessionId };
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

export function deleteDayHotel(id: string): { deleted: boolean; sessionId?: string } {
  const existing = getHotel(id);
  if (!existing) return { deleted: false };
  const proj = getProject(existing.projectId);

  db.prepare('DELETE FROM day_hotels WHERE id = ?').run(id);
  if (proj) {
    const sess = ensureSession(proj.sessionId);
    const filtered = sess.selectedNodes.filter((k) => k !== `hotel:${id}`);
    if (filtered.length !== sess.selectedNodes.length) {
      updateSessionState(proj.sessionId, { selectedNodes: filtered });
    }
  }
  return { deleted: true, sessionId: proj?.sessionId };
}

export function replaceProjectPlan(
  projectId: string,
  plan: {
    name?: string;
    description?: string;
    homeTimezone?: string;
    dates?: string[];
    clearExisting?: boolean;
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
    }>;
  }
): { project: Project; blocks: TripBlock[]; hotels: DayHotel[] } {
  const existing = getProject(projectId);
  if (!existing) throw new Error(`Project "${projectId}" not found.`);
  if (!Array.isArray(plan?.blocks)) {
    throw new Error('plan.blocks must be an array.');
  }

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
      createBlock({ projectId, ...b, updatedBy: 'agent' });
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const updatedProj = getProject(projectId)!;
  const sess = ensureSession(updatedProj.sessionId);
  // Only adjust session UI state if this project is the session's active project
  if (sess.activeProjectId === projectId) {
    if (plan.homeTimezone) {
      updateSessionState(updatedProj.sessionId, {
        displayTimezone: updatedProj.homeTimezone,
        selectedNodes: [],
        activeBlockId: null,
      });
    } else if (plan.clearExisting !== false) {
      updateSessionState(updatedProj.sessionId, {
        selectedNodes: [],
        activeBlockId: null,
      });
    }
  }

  return {
    project: updatedProj,
    blocks: listBlocks(projectId),
    hotels: listHotels(projectId),
  };
}

export function getSnapshot(rawSessionId: string, preferredTz?: string): AppSnapshot {
  const session = ensureSession(rawSessionId, preferredTz);
  const projects = listProjects(session.sessionId);
  const activeProject = getProject(session.activeProjectId) ?? projects[0];
  const blocks = listBlocks(activeProject.id);
  const hotels = listHotels(activeProject.id);
  return {
    session,
    projects,
    activeProject,
    blocks,
    hotels,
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
