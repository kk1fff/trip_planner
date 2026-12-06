import type {
  AppSnapshot,
  DayHotel,
  HotelSlot,
  MapSnapshotRecord,
  Project,
  ProjectVersionDetail,
  ProjectVersionSummary,
  SessionState,
  Todo,
  TripBlock,
  VersionActor,
} from '../../shared/types.js';
import type { BlockPatch, NewBlockInput } from '../domain/blocks.js';
import type { HotelInput } from '../domain/hotels.js';
import type { NewProjectInput, ProjectPatch } from '../domain/projects.js';
import type { MapSnapshotInput } from '../domain/mapSnapshot.js';
import type { Presence, StoredPresence } from '../domain/presence.js';
import type { SessionPatch } from '../domain/sessions.js';
import type { NewTodoInput, TodoPatch } from '../domain/todos.js';

export * from './errors.js';

/**
 * Every change to project content states what it is based on.
 *  - `baseVersion`: the (internal, plain integer) version the caller last saw.
 *  - `unconditional`: internal callers only (importer, admin tooling); recorded in history.
 * The edge turns a verified version token into `baseVersion`; clients never send `unconditional`.
 */
export type Precondition =
  | { baseVersion: number }
  | { unconditional: true; reason: string };

/** Audit data recorded with the version a write produces. */
export interface WriteMeta {
  actor: VersionActor;
  action: string;
  summary?: string;
}

export interface WriteResult {
  /** The project's version after this write. */
  newVersion: number;
}

export interface VersionFilters {
  actor?: VersionActor;
  blockId?: string;
  checkpointsOnly?: boolean;
  limit?: number;
}

export interface PlanInput {
  name?: string;
  description?: string;
  homeTimezone?: string;
  dates?: string[];
  clearExisting?: boolean;
  actor?: VersionActor;
  hotels?: HotelInput[];
  blocks: NewBlockInput[];
}

export interface PlanResult extends WriteResult {
  project: Project;
  blocks: TripBlock[];
  hotels: DayHotel[];
}

export interface CreateProjectInput extends NewProjectInput {
  actor?: VersionActor;
}

export interface LegacyClaim {
  activeProjectId: string;
  projectIds: string[];
}

/** Reads of project content. Never has side effects. */
export interface ProjectReadStore {
  getProject(id: string): Promise<Project | null>;
  /** The project's current version (the compare-and-set counter), or null if it does not exist. */
  getCurrentVersion(projectId: string): Promise<number | null>;
  listBlocks(projectId: string): Promise<TripBlock[]>;
  getBlock(id: string): Promise<TripBlock | null>;
  listHotels(projectId: string): Promise<DayHotel[]>;
  getHotel(id: string): Promise<DayHotel | null>;
  listVersions(projectId: string, filters?: VersionFilters): Promise<ProjectVersionSummary[]>;
  getVersion(projectId: string, versionId: string): Promise<ProjectVersionDetail | null>;
  getLatestVersion(projectId: string): Promise<ProjectVersionSummary | null>;
  /** In display order. */
  listTodos(projectId: string): Promise<Todo[]>;
  getTodo(id: string): Promise<Todo | null>;
}

/**
 * Changes to project content. EVERY method takes a Precondition first and produces exactly one
 * new version atomically (data change + version bump + history row in one transaction).
 */
export interface ProjectWriteStore {
  updateProject(
    pre: Precondition,
    projectId: string,
    patch: ProjectPatch,
    meta: WriteMeta
  ): Promise<WriteResult & { project: Project }>;
  deleteProject(pre: Precondition, projectId: string): Promise<boolean>;
  createBlock(
    pre: Precondition,
    projectId: string,
    input: NewBlockInput,
    meta: WriteMeta
  ): Promise<WriteResult & { block: TripBlock }>;
  updateBlock(
    pre: Precondition,
    blockId: string,
    patch: BlockPatch,
    meta: WriteMeta
  ): Promise<(WriteResult & { block: TripBlock }) | null>;
  deleteBlock(
    pre: Precondition,
    blockId: string,
    meta: WriteMeta
  ): Promise<(WriteResult & { projectId: string }) | null>;
  upsertDayHotel(
    pre: Precondition,
    projectId: string,
    input: HotelInput,
    meta: WriteMeta
  ): Promise<WriteResult & { hotel: DayHotel }>;
  deleteDayHotel(
    pre: Precondition,
    hotelId: string,
    meta: WriteMeta
  ): Promise<(WriteResult & { projectId: string }) | null>;
  replacePlan(
    pre: Precondition,
    projectId: string,
    plan: PlanInput,
    meta?: Partial<WriteMeta>
  ): Promise<PlanResult>;
  /** Non-destructive: appends a new version whose content equals the target version. */
  restoreVersion(
    pre: Precondition,
    projectId: string,
    versionId: string,
    meta: WriteMeta & { actionOverride?: 'restore_version' | 'undo' | 'redo' }
  ): Promise<WriteResult & { restoredVersion: ProjectVersionDetail; newVersionSummary: ProjectVersionSummary }>;
}

/**
 * Todos. NOT project content: they never bump the project version or create history, so they
 * take no project Precondition. Instead every change to an existing todo states that todo's own
 * `baseVersion`; a stale one throws TodoConflictError carrying the current todo.
 */
export interface TodoStore {
  /** Inserts in the order given (the first at its placement, default the end). One transaction. */
  createTodos(projectId: string, inputs: NewTodoInput[], actor: VersionActor): Promise<Todo[]>;
  /** Null if the todo does not exist. `patch.move` reorders; `patch.blockId` re-links (null = project-wide). */
  updateTodo(todoId: string, baseVersion: number, patch: TodoPatch, actor: VersionActor): Promise<Todo | null>;
  /** Returns the deleted todo, or null if it did not exist. */
  deleteTodo(todoId: string, baseVersion: number): Promise<Todo | null>;
}

/** Creates projects (nothing exists yet, so no precondition). */
export interface ProjectCreateStore {
  createProject(input: CreateProjectInput): Promise<Project>;
  branchProject(sourceProjectId: string, versionId: string, newName?: string): Promise<Project>;
  /** Labels an existing history entry; changes no content, so it has no precondition. */
  saveCheckpoint(
    projectId: string,
    input: { checkpointName: string | null; versionId?: string }
  ): Promise<ProjectVersionSummary>;
}

/** Browser/agent session state. Single writer (the browser); last write wins by design. */
export interface SessionStore {
  createSession(projectId: string): Promise<SessionState>;
  getSession(id: string | undefined | null): Promise<SessionState | null>;
  /** Marks the user as present. Browser activity only; MCP never calls this. */
  touchSession(sessionId: string): Promise<boolean>;
  renewSession(sessionId: string): Promise<'renewed' | 'fresh' | 'gone'>;
  deleteSession(sessionId: string): Promise<void>;
  purgeExpiredSessions(): Promise<number>;
  listProjectSessions(projectId: string): Promise<SessionState[]>;
  updateSessionState(sessionId: string, patch: SessionPatch): Promise<SessionState>;
  /** Stores what the phone reports about itself. Last write wins; separate from selection state. */
  /**
   * Records that an agent just used this session. Throttled to one write per 10 s and never
   * touches `expires_at`. Returns true when it wrote (so the caller can tell the phone).
   */
  /** Highlights items on the user's screen (null clears). Not project content: no version, no history. */
  setAgentFocus(sessionId: string, focus: { nodeKeys: string[]; message: string } | null): Promise<void>;
  markAgentSeen(sessionId: string): Promise<boolean>;
  setSessionPresence(sessionId: string, presence: Presence): Promise<void>;
  getSessionPresence(sessionId: string): Promise<StoredPresence | null>;
  claimLegacySessionKey(rawKey: string): Promise<LegacyClaim | null>;
  upsertMapSnapshot(sessionId: string, input: MapSnapshotInput): Promise<MapSnapshotRecord>;
  getMapSnapshot(sessionId: string): Promise<MapSnapshotRecord | null>;
}

export interface StoreHealth {
  reachable: boolean;
  schemaVersion: number;
  serverVersion: string;
}

export interface Store extends ProjectReadStore, ProjectWriteStore, ProjectCreateStore, SessionStore, TodoStore {
  health(): Promise<StoreHealth>;
  close(): Promise<void>;
}

export type { AppSnapshot, HotelSlot };
