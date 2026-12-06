import { z } from 'zod';
import type {
  BlockCategory,
  DayHotel,
  MapDrawingStroke,
  MapSnapshotRecord,
  MapViewportBounds,
  Project,
  ProjectVersionSummary,
  SessionState,
  Todo,
  TravelMode,
  TripBlock,
} from '../../../shared/types.js';
import { normalizeTimezone } from '../../../shared/timezone.js';
import { normalizePlaces } from '../../../shared/places.js';
import type { BlockFields } from '../../domain/blocks.js';
import type { HotelFields } from '../../domain/hotels.js';
import type { TodoFields } from '../../domain/todos.js';
import type { ProjectFields } from '../../domain/projects.js';
import { sanitizeDrawings, sniffSnapshotMimeType } from '../../domain/mapSnapshot.js';

/**
 * The `data` JSONB bag of each table. Real columns hold only keys, filters and housekeeping.
 *
 * Reading is tolerant: every field falls back to a default, unknown keys are dropped, and the
 * shape version `v` lets later code upgrade older rows lazily. Writing always emits the latest
 * shape. Add a field = add it here with a default; remove one = stop writing it.
 */
export const SHAPE_VERSION = 1;

const s = (d = '') => z.string().catch(d);
const n = <T extends number | null>(d: T) => z.number().nullable().catch(d);
const arr = <T extends z.ZodTypeAny>(t: T) => z.array(t).catch([]);

const ProjectBag = z.object({
  v: z.number().catch(SHAPE_VERSION),
  name: s('Untitled Trip'),
  description: s(''),
  homeTimezone: s('Asia/Tokyo'),
  dates: arr(z.string()),
});

const SessionBag = z.object({
  v: z.number().catch(SHAPE_VERSION),
  displayTimezone: s('Asia/Tokyo'),
  displayTimezonePinned: z.boolean().catch(false),
  hotelTzPolicy: z.enum(['follow-tz', 'pin-local']).catch('follow-tz'),
  selectedNodes: arr(z.string()),
  activeBlockId: z.string().nullable().catch(null),
  lastUserSeenAt: s(''),
  lastAgentSeenAt: z.string().nullable().catch(null),
  agentFocus: z
    .object({ nodeKeys: z.array(z.string()), message: z.string(), setAt: z.string(), expiresAt: z.number() })
    .nullable()
    .catch(null),
});

const BlockBag = z.object({
  v: z.number().catch(SHAPE_VERSION),
  kind: z.enum(['activity', 'transition']).catch('activity'),
  topic: s('Untitled Block'),
  location: s(''),
  address: s(''),
  lat: n(null),
  lng: n(null),
  category: s('activity'),
  travelMode: s('transit'),
  durationText: s(''),
  costEstimate: s(''),
  notes: s(''),
  places: z.unknown().catch([]),
  updatedBy: z.enum(['user', 'agent']).catch('user'),
});

const HotelBag = z.object({
  v: z.number().catch(SHAPE_VERSION),
  localTimezone: s('Asia/Tokyo'),
  localTime: s(''),
  name: s(''),
  location: s(''),
  address: s(''),
  lat: n(null),
  lng: n(null),
  notes: s(''),
});

const TodoBag = z.object({
  v: z.number().catch(SHAPE_VERSION),
  title: s('Untitled'),
  createdBy: z.enum(['user', 'agent']).catch('user'),
  doneBy: z.enum(['user', 'agent']).nullable().catch(null),
  doneAt: z.string().nullable().catch(null),
});

const VersionBag = z.object({
  v: z.number().catch(SHAPE_VERSION),
  actor: z.enum(['user', 'agent']).catch('user'),
  action: s(''),
  summary: s(''),
  checkpointName: z.string().nullable().catch(null),
  touchedBlockIds: arr(z.string()),
  /** Keys used by the conflict check: `blk:<id>`, `hotel:<id>`, `project`, or `*` for bulk. */
  touchedKeys: z.array(z.string()).catch(['*']),
  addedCount: z.number().catch(0),
  modifiedCount: z.number().catch(0),
  removedCount: z.number().catch(0),
  unconditionalReason: z.string().nullable().catch(null),
});

const MapBag = z.object({
  v: z.number().catch(SHAPE_VERSION),
  width: z.number().catch(1),
  height: z.number().catch(1),
  zoom: z.number().catch(12),
  center: z.object({ lat: z.number(), lng: z.number() }).catch({ lat: 35.6812, lng: 139.7671 }),
  bounds: z
    .object({ north: z.number(), south: z.number(), east: z.number(), west: z.number() })
    .catch({ north: 35.75, south: 35.6, east: 139.85, west: 139.68 }),
  drawings: z.unknown().catch([]),
});

const LegacyBag = z.object({
  v: z.number().catch(SHAPE_VERSION),
  projectIds: arr(z.string()),
});

function obj(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

type Row = Record<string, unknown>;

// --- writers: domain fields -> bag ---

export const projectBag = (f: ProjectFields) => ({
  v: SHAPE_VERSION,
  name: f.name,
  description: f.description,
  homeTimezone: f.homeTimezone,
  dates: f.dates,
});

export const blockBag = (f: BlockFields) => ({
  v: SHAPE_VERSION,
  kind: f.kind,
  topic: f.topic,
  location: f.location,
  address: f.address,
  lat: f.lat,
  lng: f.lng,
  category: f.category,
  travelMode: f.travelMode,
  durationText: f.durationText,
  costEstimate: f.costEstimate,
  notes: f.notes,
  places: f.places,
  updatedBy: f.updatedBy,
});

export const hotelBag = (f: HotelFields) => ({
  v: SHAPE_VERSION,
  localTimezone: f.localTimezone,
  localTime: f.localTime,
  name: f.name,
  location: f.location,
  address: f.address,
  lat: f.lat,
  lng: f.lng,
  notes: f.notes,
});

export const todoBag = (f: TodoFields) => ({
  v: SHAPE_VERSION,
  title: f.title,
  createdBy: f.createdBy,
  doneBy: f.doneBy,
  doneAt: f.doneAt,
});

// --- readers: row -> domain object ---

export function mapTodo(row: Row): Todo {
  const d = TodoBag.parse(obj(row.data));
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    blockId: row.block_id === null || row.block_id === undefined ? null : String(row.block_id),
    title: d.title,
    done: Boolean(row.done),
    sortKey: String(row.sort_key),
    version: Number(row.version),
    createdBy: d.createdBy,
    doneBy: d.doneBy,
    doneAt: d.doneAt,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapProject(row: Row): Project {
  const d = ProjectBag.parse(obj(row.data));
  return {
    id: String(row.id),
    name: d.name,
    description: d.description,
    homeTimezone: normalizeTimezone(d.homeTimezone, 'Asia/Tokyo'),
    dates: [...d.dates].sort(),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapBlock(row: Row): TripBlock {
  const d = BlockBag.parse(obj(row.data));
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    kind: d.kind,
    startUtc: Number(row.start_utc),
    endUtc: Number(row.end_utc),
    topic: d.topic,
    location: d.location,
    address: d.address,
    lat: d.lat,
    lng: d.lng,
    category: d.category as BlockCategory,
    travelMode: d.travelMode as TravelMode,
    durationText: d.durationText,
    costEstimate: d.costEstimate,
    notes: d.notes,
    places: normalizePlaces(d.places),
    updatedBy: d.updatedBy,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapHotel(row: Row): DayHotel {
  const d = HotelBag.parse(obj(row.data));
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    slot: row.slot === 'end' ? 'end' : 'start',
    localDate: String(row.local_date),
    localTimezone: normalizeTimezone(d.localTimezone, 'Asia/Tokyo'),
    localTime: d.localTime,
    instantUtc: row.instant_utc === null || row.instant_utc === undefined ? null : Number(row.instant_utc),
    name: d.name,
    location: d.location,
    address: d.address,
    lat: d.lat,
    lng: d.lng,
    notes: d.notes,
    updatedAt: String(row.updated_at),
  };
}

/** `row` must include `home_timezone` (joined from the project). */
export function mapSession(row: Row): SessionState {
  const d = SessionBag.parse(obj(row.data));
  const home = String(row.home_timezone ?? d.displayTimezone);
  return {
    sessionId: String(row.session_id),
    projectId: String(row.project_id),
    // Effective viewing zone: the project's zone unless the user pinned another one.
    displayTimezone: normalizeTimezone(d.displayTimezonePinned ? d.displayTimezone : home, home),
    displayTimezonePinned: d.displayTimezonePinned,
    hotelTzPolicy: d.hotelTzPolicy,
    selectedNodes: d.selectedNodes,
    activeBlockId: d.activeBlockId,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastUserSeenAt: d.lastUserSeenAt || String(row.created_at),
    lastAgentSeenAt: d.lastAgentSeenAt,
    // A highlight that outlived its safety expiry is simply not shown.
    agentFocus: d.agentFocus && d.agentFocus.expiresAt > Date.now() ? { nodeKeys: d.agentFocus.nodeKeys, message: d.agentFocus.message, setAt: d.agentFocus.setAt, expiresAt: new Date(d.agentFocus.expiresAt).toISOString() } : null,
    expiresAt: new Date(Number(row.expires_at)).toISOString(),
  };
}

export function mapVersionSummary(row: Row): ProjectVersionSummary {
  const d = VersionBag.parse(obj(row.data));
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    versionNum: Number(row.version_num),
    actor: d.actor,
    action: d.action,
    summary: d.summary,
    checkpointName: d.checkpointName,
    addedCount: d.addedCount,
    modifiedCount: d.modifiedCount,
    removedCount: d.removedCount,
    touchedBlockIds: d.touchedBlockIds,
    createdAt: String(row.created_at),
  };
}

export function versionTouchedKeys(row: Row): string[] {
  return VersionBag.parse(obj(row.data)).touchedKeys;
}

export function mapMapSnapshot(row: Row): MapSnapshotRecord {
  const d = MapBag.parse(obj(row.data));
  const imageBase64 = String(row.image_base64);
  const drawings: MapDrawingStroke[] = sanitizeDrawings(d.drawings);
  return {
    sessionId: String(row.session_id),
    projectId: String(row.project_id),
    imageBase64,
    mimeType: sniffSnapshotMimeType(imageBase64) ?? 'image/png',
    width: d.width,
    height: d.height,
    zoom: d.zoom,
    center: d.center,
    bounds: d.bounds as MapViewportBounds,
    drawings,
    updatedAt: String(row.updated_at),
  };
}

export function legacyProjectIds(row: Row): string[] {
  return LegacyBag.parse(obj(row.data)).projectIds;
}

export const sessionBag = (f: {
  displayTimezone: string;
  displayTimezonePinned: boolean;
  hotelTzPolicy: string;
  selectedNodes: string[];
  activeBlockId: string | null;
  lastUserSeenAt: string;
}) => ({ v: SHAPE_VERSION, ...f });

export const versionBag = (f: {
  actor: string;
  action: string;
  summary: string;
  checkpointName: string | null;
  touchedBlockIds: string[];
  touchedKeys: string[];
  addedCount: number;
  modifiedCount: number;
  removedCount: number;
  unconditionalReason: string | null;
}) => ({ v: SHAPE_VERSION, ...f });

export const mapBag = (f: {
  width: number;
  height: number;
  zoom: number;
  center: unknown;
  bounds: unknown;
  drawings: unknown;
}) => ({ v: SHAPE_VERSION, ...f });
