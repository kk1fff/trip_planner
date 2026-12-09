export type BlockKind = 'activity' | 'transition';

export type BlockCategory =
  | 'sightseeing'
  | 'food'
  | 'activity'
  | 'hotel'
  | 'other';

export type PlaceType =
  | 'restaurant'
  | 'cafe'
  | 'shop'
  | 'activity'
  | 'sight'
  | 'other';

/** A mini-place to visit while at a block's location (store, restaurant, ...). */
export interface BlockPlace {
  id: string;
  type: PlaceType;
  title: string;
  address: string;
  lat: number | null;
  lng: number | null;
}

export type TravelMode = 'transit' | 'walking' | 'driving' | 'bicycling';

export type HotelSlot = 'start' | 'end';

export type HotelTzPolicy = 'follow-tz' | 'pin-local';

export type VersionActor = 'user' | 'agent';

export interface Project {
  id: string;
  name: string;
  description: string;
  homeTimezone: string; // IANA timezone, e.g. 'Asia/Tokyo'
  dates: string[]; // Ordered YYYY-MM-DD dates
  createdAt: string;
  updatedAt: string;
}

export interface TripBlock {
  id: string;
  projectId: string;
  kind: BlockKind;
  startUtc: number; // epoch ms
  endUtc: number; // epoch ms
  topic: string;
  location: string;
  address: string;
  lat: number | null;
  lng: number | null;
  category: BlockCategory;
  // Transition-specific fields
  travelMode: TravelMode;
  durationText: string;
  costEstimate: string;
  notes: string;
  /** Ordered mini-places to visit at this block's location (activity blocks). */
  places: BlockPlace[];
  updatedBy: VersionActor;
  createdAt: string;
  updatedAt: string;
}

export interface DayHotel {
  id: string;
  projectId: string;
  slot: HotelSlot;
  localDate: string; // YYYY-MM-DD canonical destination date
  localTimezone: string; // IANA timezone
  localTime: string; // 'HH:MM' or '' (flexible)
  instantUtc: number | null; // epoch ms when localTime is set
  name: string;
  location: string;
  address: string;
  lat: number | null;
  lng: number | null;
  notes: string;
  updatedAt: string;
}

export interface AgentFocus {
  /** Node keys (`blk:<id>` / `hotel:<id>`) to highlight. */
  nodeKeys: string[];
  message: string;
  setAt: string;
  /** ISO time after which the highlight is dropped on its own. */
  expiresAt: string;
}

export interface SessionState {
  sessionId: string;
  /** The single project this session is bound to (for its whole life). */
  projectId: string;
  /** Effective viewing zone: the project's timezone unless the user pinned another one. */
  displayTimezone: string;
  /** True only when the user explicitly chose a viewing zone different from the project's. */
  displayTimezonePinned: boolean;
  hotelTzPolicy: HotelTzPolicy;
  // Ordered node keys: 'blk:<blockId>' or 'hotel:<hotelId>'
  selectedNodes: string[];
  // Currently focused block in editor (activity or transition)
  activeBlockId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Last time the human user (browser) was active; MCP calls never update this. */
  lastUserSeenAt: string;
  /** Last time an agent resolved this session over MCP (null if never). Does not extend the session. */
  lastAgentSeenAt: string | null;
  /** What the agent is pointing at on this user's screen ("this is the one I mean"); null when nothing. */
  agentFocus: AgentFocus | null;
  /** ISO time after which the session is purged. Only browser activity extends it. */
  expiresAt: string;
}

export interface FieldChange {
  field: string;
  before: string;
  after: string;
}

export interface VersionBlockDiff {
  id: string;
  kind: BlockKind;
  topic: string;
  status: 'added' | 'modified' | 'removed';
  changes?: FieldChange[];
  beforeBlock?: TripBlock;
  afterBlock?: TripBlock;
}

export interface VersionHotelDiff {
  id: string;
  slot: HotelSlot;
  localDate: string;
  name: string;
  status: 'added' | 'modified' | 'removed';
  changes?: FieldChange[];
  beforeHotel?: DayHotel;
  afterHotel?: DayHotel;
}

export interface VersionDiff {
  addedCount: number;
  modifiedCount: number;
  removedCount: number;
  projectChanges: FieldChange[];
  blocks: VersionBlockDiff[];
  hotels: VersionHotelDiff[];
}

export interface ProjectVersionSnapshot {
  project: {
    name: string;
    description: string;
    homeTimezone: string;
    dates: string[];
  };
  blocks: TripBlock[];
  hotels: DayHotel[];
}

export interface ProjectVersionSummary {
  id: string;
  projectId: string;
  versionNum: number;
  actor: VersionActor;
  action: string;
  summary: string;
  checkpointName: string | null;
  addedCount: number;
  modifiedCount: number;
  removedCount: number;
  touchedBlockIds: string[];
  createdAt: string;
}

export interface ProjectVersionDetail extends ProjectVersionSummary {
  snapshot: ProjectVersionSnapshot;
  diff: VersionDiff;
}

/**
 * A to-do item. Todos are NOT part of project versioning/history: each one carries its own
 * `version` (optimistic concurrency per todo), so checking items off never produces a project
 * version and two people editing different todos never conflict.
 */
export interface Todo {
  id: string;
  projectId: string;
  /** The block this todo is about, or null for project-wide. May name a block that no longer exists. */
  blockId: string | null;
  title: string;
  done: boolean;
  /** Fractional ordering key: todos sort by (sortKey, id) over the whole project. */
  sortKey: string;
  /** Bumped on every change; writes must state the version they are based on. */
  version: number;
  createdBy: VersionActor;
  doneBy: VersionActor | null;
  doneAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AppSnapshot {
  session: SessionState;
  project: Project;
  blocks: TripBlock[];
  hotels: DayHotel[];
  /** In display order (see Todo.sortKey). */
  todos: Todo[];
  currentVersionNum: number;
  latestVersionActor: VersionActor | null;
  latestVersionAt: string | null;
  /**
   * Opaque, signed token for the project's current version. Send it back as the base of the
   * next write (`If-Match`); the server rejects stale or forged ones.
   */
  versionToken: string;
  /** Server clock (ms since epoch) when this snapshot was built; lets the phone age server timestamps without trusting its own clock. */
  serverNow: number;
}

export interface ResolvedEndpoint {
  label: string;
  /** For display: the stop's place, falling back to its title. */
  location: string;
  /** The stop's own Place field only (no title fallback): what Google Maps may be given. */
  place: string;
  address: string;
  lat: number | null;
  lng: number | null;
  source: 'Previous Block' | 'Next Block' | 'Day Start Hotel' | 'Day End Hotel' | 'None';
  blockId?: string;
  hotelId?: string;
}

export interface MapDrawingStroke {
  id: string;
  color: string;
  points: Array<[number, number]>; // [lat, lng] geo coordinates
}

export interface MapViewportBounds {
  north: number;
  south: number;
  east: number;
  west: number;
}

export interface MapSnapshotRecord {
  sessionId: string;
  projectId: string;
  imageBase64: string;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  zoom: number;
  center: { lat: number; lng: number };
  bounds: MapViewportBounds;
  drawings: MapDrawingStroke[];
  updatedAt: string;
}
