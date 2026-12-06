import type {
  AppSnapshot,
  BlockCategory,
  BlockPlace,
  BlockKind,
  DayHotel,
  HotelSlot,
  HotelTzPolicy,
  MapDrawingStroke,
  MapSnapshotRecord,
  MapViewportBounds,
  Project,
  ProjectVersionDetail,
  ProjectVersionSummary,
  Todo,
  TravelMode,
  TripBlock,
  VersionActor,
} from '../shared/types';
import type { TodoPlacement } from '../shared/todoKeys';
import { projectIdForVersionedWrite, SerialQueue, tokenNumber, VersionTracker } from './versionSync';

const RECENT_KEY = 'tripcanvas_recent_projects';
const PROJECT_PATH_RE = /^\/p\/([a-zA-Z0-9_-]{1,64})\/?$/;

export interface RecentProject {
  id: string;
  name: string;
  openedAt: number;
}

function safeStorageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore storage errors in private/restricted modes
  }
}

/** Project id from the current URL (`/p/<projectId>`), or null (landing page). */
export function getProjectIdFromLocation(): string | null {
  const m = PROJECT_PATH_RE.exec(window.location.pathname);
  return m ? m[1] : null;
}

export function projectPath(projectId: string): string {
  return `/p/${encodeURIComponent(projectId)}`;
}

export function getRecentProjects(): RecentProject[] {
  try {
    const parsed = JSON.parse(safeStorageGet(RECENT_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string')
      .map((p) => ({ id: p.id, name: p.name, openedAt: Number(p.openedAt) || 0 }))
      .sort((a, b) => b.openedAt - a.openedAt)
      .slice(0, 50);
  } catch {
    return [];
  }
}

export function rememberProject(project: { id: string; name: string }, touch = true): void {
  const existing = getRecentProjects();
  const prev = existing.find((p) => p.id === project.id);
  const next: RecentProject = {
    id: project.id,
    name: project.name,
    openedAt: touch ? Date.now() : (prev?.openedAt ?? Date.now()),
  };
  safeStorageSet(
    RECENT_KEY,
    JSON.stringify([next, ...existing.filter((p) => p.id !== project.id)].slice(0, 50))
  );
}

export function forgetProject(projectId: string): void {
  safeStorageSet(
    RECENT_KEY,
    JSON.stringify(getRecentProjects().filter((p) => p.id !== projectId))
  );
}

export class ApiError extends Error {
  status: number;
  code?: string;
  /** The rest of the error body (e.g. the current `todo` on a todo conflict). */
  details?: Record<string, unknown>;
  constructor(message: string, status: number, code?: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const versions = new VersionTracker();
const writeQueue = new SerialQueue();

let conflictHandler: ((projectId: string) => void) | null = null;
/** Called when the server refuses a change because the project moved on under it. */
export function setConflictHandler(fn: ((projectId: string) => void) | null): void {
  conflictHandler = fn;
}

/** The project's current version token, fetched when none is known yet. */
async function currentVersionToken(projectId: string): Promise<string> {
  const known = versions.get(projectId);
  if (known) return known;
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, { credentials: 'same-origin' });
  versions.note(projectId, res.headers.get('X-Project-Version'));
  const token = versions.get(projectId);
  if (!token) throw new ApiError('Could not determine the project version.', res.status);
  return token;
}

const PROJECT_API_RE = /^\/api\/projects\/([a-zA-Z0-9_-]{1,64})(?:\/|$|\?)/;

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const projectId = projectIdForVersionedWrite((init?.method ?? 'GET').toUpperCase(), url);
  if (!projectId) return apiRequest<T>(url, init);
  // One content write at a time per project, each based on the newest version we know of.
  return writeQueue.run(projectId, async () => {
    const token = await currentVersionToken(projectId);
    return apiRequest<T>(url, { ...init, headers: { ...(init?.headers ?? {}), 'If-Match': token } });
  });
}

async function apiRequest<T>(url: string, init?: RequestInit, retried = false): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });

  // Cookie lapsed (e.g. laptop slept past the TTL): mint a fresh session once and retry.
  if (res.status === 401 && !retried) {
    const m = PROJECT_API_RE.exec(url);
    if (m && !url.endsWith('/session')) {
      let code: string | undefined;
      try {
        code = ((await res.clone().json()) as { code?: string }).code;
      } catch {
        // ignore
      }
      if (code === 'no_session') {
        await bootstrapSession(m[1]);
        return apiRequest<T>(url, init, true);
      }
    }
  }

  const projectForVersion = PROJECT_API_RE.exec(url)?.[1];
  // Only our own successful write moves the token on its own, and only when nobody else wrote in
  // between (it is exactly one ahead of what we based it on). Anything else must come with fresh
  // content (snapshot load or SSE), otherwise we would claim to have seen changes we have not.
  const sentBase = (init?.headers as Record<string, string> | undefined)?.['If-Match'];
  if (projectForVersion && res.ok && sentBase) {
    const next = tokenNumber(res.headers.get('X-Project-Version'));
    const base = tokenNumber(sentBase);
    if (next !== null && base !== null && next === base + 1) {
      versions.note(decodeURIComponent(projectForVersion), res.headers.get('X-Project-Version'));
    }
  }

  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    let code: string | undefined;
    let details: Record<string, unknown> | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string } & Record<string, unknown>;
      if (body.error) msg = body.error;
      code = body.code;
      details = body;
    } catch {
      // ignore
    }
    if (res.status === 409 && code === 'conflict') {
      msg = 'Someone else changed this project at the same time, so your change was not applied. The latest version has been loaded.';
      if (projectForVersion) conflictHandler?.(decodeURIComponent(projectForVersion));
    }
    throw new ApiError(msg, res.status, code, details);
  }
  return (await res.json()) as T;
}

const proj = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}`;

/** Reuses the signed session cookie when valid, otherwise the server mints a new session. */
const bootstrapInFlight = new Map<string, Promise<{ session: AppSnapshot['session']; created: boolean }>>();

export function bootstrapSession(
  projectId: string
): Promise<{ session: AppSnapshot['session']; created: boolean }> {
  // De-dupe concurrent bootstraps (tabs/StrictMode/retries) so we don't mint orphan sessions.
  const existing = bootstrapInFlight.get(projectId);
  if (existing) return existing;
  const p = apiJson<{ session: AppSnapshot['session']; created: boolean }>(`${proj(projectId)}/session`, {
    method: 'POST',
    body: '{}',
  }).finally(() => bootstrapInFlight.delete(projectId));
  bootstrapInFlight.set(projectId, p);
  return p;
}

/** Old `?session=<key>` URL: server mints a new session for the old key's project and deletes the key. */
type LegacyClaim = { projectId: string; projectIds: string[]; projects: Array<{ id: string; name: string }> };
const legacyClaims = new Map<string, Promise<LegacyClaim>>();

export function claimLegacySession(oldKey: string): Promise<LegacyClaim> {
  // The server deletes the key on the first claim, so the request must be sent exactly once
  // per page load (React StrictMode runs effects twice in dev).
  const existing = legacyClaims.get(oldKey);
  if (existing) return existing;
  const p = apiJson<LegacyClaim>(`/api/legacy/sessions/${encodeURIComponent(oldKey)}/claim`, {
    method: 'POST',
    body: '{}',
  });
  legacyClaims.set(oldKey, p);
  return p;
}

export async function fetchSnapshot(projectId: string): Promise<AppSnapshot> {
  const snap = await apiJson<AppSnapshot>(`${proj(projectId)}/snapshot`);
  versions.note(projectId, snap.versionToken);
  return snap;
}

export type MapSnapshotMeta = Omit<MapSnapshotRecord, 'imageBase64'>;

export function uploadMapSnapshotApi(
  projectId: string,
  payload: {
    imageBase64: string;
    width: number;
    height: number;
    zoom: number;
    center: { lat: number; lng: number };
    bounds: MapViewportBounds;
    drawings: MapDrawingStroke[];
  }
): Promise<{ ok: boolean; updatedAt: string; drawingCount: number }> {
  return apiJson(`${proj(projectId)}/session/map-snapshot`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function fetchMapSnapshotMetaApi(projectId: string): Promise<MapSnapshotMeta | null> {
  const res = await apiJson<{ snapshot: MapSnapshotMeta | null }>(
    `${proj(projectId)}/session/map-snapshot?includeImage=0`
  );
  return res.snapshot ?? null;
}

export function patchSessionState(
  projectId: string,
  patch: {
    displayTimezone?: string;
    hotelTzPolicy?: HotelTzPolicy;
    selectedNodes?: string[];
    activeBlockId?: string | null;
  }
): Promise<unknown> {
  return apiJson(`${proj(projectId)}/session/state`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

/** New session id for this browser; the old one stops working at once. */
export function resetSession(projectId: string): Promise<{ session: AppSnapshot['session'] }> {
  return apiJson(`${proj(projectId)}/session/reset`, { method: 'POST', body: '{}' });
}

/** The user dismisses the agent's highlight. */
export function dismissAgentFocus(projectId: string): Promise<unknown> {
  return apiJson(`${proj(projectId)}/session/focus`, { method: 'DELETE' });
}

export function putSessionPresence(projectId: string, report: unknown): Promise<unknown> {
  return apiJson(`${proj(projectId)}/session/presence`, {
    method: 'PUT',
    body: JSON.stringify(report),
    keepalive: true,
  });
}

export function createProjectApi(input: {
  name?: string;
  description?: string;
  homeTimezone?: string;
  startDate?: string;
  numDays?: number;
  dates?: string[];
}): Promise<Project> {
  return apiJson<Project>('/api/projects', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateProjectApi(
  projectId: string,
  patch: {
    name?: string;
    description?: string;
    homeTimezone?: string;
    dates?: string[];
  }
): Promise<Project> {
  return apiJson<Project>(proj(projectId), {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export async function deleteProjectApi(projectId: string): Promise<void> {
  await apiJson(proj(projectId), { method: 'DELETE' });
  versions.forget(projectId);
}

export function createBlockApi(
  projectId: string,
  input: {
    kind: BlockKind;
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
  }
): Promise<TripBlock> {
  return apiJson<TripBlock>(`${proj(projectId)}/blocks`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateBlockApi(
  projectId: string,
  blockId: string,
  patch: Partial<{
    kind: BlockKind;
    startUtc: number;
    endUtc: number;
    topic: string;
    location: string;
    address: string;
    lat: number | null;
    lng: number | null;
    category: BlockCategory;
    travelMode: TravelMode;
    durationText: string;
    costEstimate: string;
    notes: string;
    places: BlockPlace[];
    action: 'update_block' | 'move_block' | 'resize_block';
  }>
): Promise<TripBlock> {
  return apiJson<TripBlock>(`${proj(projectId)}/blocks/${encodeURIComponent(blockId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteBlockApi(projectId: string, blockId: string): Promise<void> {
  return apiJson(`${proj(projectId)}/blocks/${encodeURIComponent(blockId)}`, { method: 'DELETE' });
}

export function upsertHotelApi(
  projectId: string,
  input: {
    slot: HotelSlot;
    localDate: string;
    localTimezone: string;
    localTime: string;
    name: string;
    location: string;
    address?: string;
    lat?: number | null;
    lng?: number | null;
    notes?: string;
  }
): Promise<DayHotel> {
  return apiJson<DayHotel>(`${proj(projectId)}/hotels`, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

export function deleteHotelApi(projectId: string, hotelId: string): Promise<void> {
  return apiJson(`${proj(projectId)}/hotels/${encodeURIComponent(hotelId)}`, { method: 'DELETE' });
}

// --- Version History & Checkpoints ---

export function listVersionsApi(
  projectId: string,
  filters?: { actor?: VersionActor; blockId?: string; checkpointsOnly?: boolean }
): Promise<ProjectVersionSummary[]> {
  const params = new URLSearchParams();
  if (filters?.actor) params.set('actor', filters.actor);
  if (filters?.blockId) params.set('blockId', filters.blockId);
  if (filters?.checkpointsOnly) params.set('checkpointsOnly', 'true');
  const qs = params.toString() ? `?${params.toString()}` : '';
  return apiJson<ProjectVersionSummary[]>(
    `/api/projects/${encodeURIComponent(projectId)}/versions${qs}`,
    undefined
  );
}

export function getVersionDetailApi(
  projectId: string,
  versionId: string
): Promise<ProjectVersionDetail> {
  return apiJson<ProjectVersionDetail>(
    `/api/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}`,
    undefined
  );
}

export function saveCheckpointApi(
  projectId: string,
  input: { checkpointName: string | null; versionId?: string }
): Promise<ProjectVersionSummary> {
  return apiJson<ProjectVersionSummary>(
    `/api/projects/${encodeURIComponent(projectId)}/checkpoints`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  );
}

export function restoreVersionApi(
  projectId: string,
  versionId: string,
  action: 'restore_version' | 'undo' | 'redo' = 'restore_version'
): Promise<{ restoredVersion: ProjectVersionSummary; newVersion: ProjectVersionSummary }> {
  return apiJson(
    `/api/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/restore`,
    { method: 'POST', body: JSON.stringify({ action }) }
  );
}

export function branchVersionApi(
  projectId: string,
  versionId: string,
  name?: string
): Promise<Project> {
  return apiJson<Project>(
    `/api/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/branch`,
    {
      method: 'POST',
      body: JSON.stringify(name ? { name } : {}),
    }
  );
}

export interface GeocodeResult {
  displayName: string;
  lat: number;
  lng: number;
}

export function geocodeApi(query: string): Promise<GeocodeResult[]> {
  return apiJson<GeocodeResult[]>(`/api/geocode?q=${encodeURIComponent(query)}`);
}

export interface OsrmRouteResult {
  distanceMeters: number;
  durationSeconds: number;
  geometry: Array<[number, number]>;
  mode: TravelMode;
}

export async function fetchOsrmRouteApi(
  points: Array<{ lat: number; lng: number }>,
  mode: TravelMode
): Promise<OsrmRouteResult | null> {
  try {
    return await apiJson<OsrmRouteResult>('/api/osrm-route', {
      method: 'POST',
      body: JSON.stringify({ points, mode }),
    });
  } catch {
    return null;
  }
}

export function subscribeProjectEvents(
  projectId: string,
  handlers: {
    onSnapshot: (snap: AppSnapshot, reason?: string) => void;
    onStatus: (connected: boolean) => void;
    /** The browser session was purged/expired while connected: re-bootstrap. */
    onSessionExpired: () => void;
    onProjectDeleted: () => void;
  }
): () => void {
  const es = new EventSource(`${proj(projectId)}/events`);

  es.onopen = () => handlers.onStatus(true);
  es.onerror = () => {
    handlers.onStatus(false);
    // A non-200 (e.g. 401 after the cookie lapsed) closes the stream for good: re-bootstrap.
    if (es.readyState === EventSource.CLOSED) {
      handlers.onSessionExpired();
    }
  };
  es.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data) as {
        type: string;
        reason?: string;
        payload?: AppSnapshot;
      };
      if (msg.type === 'snapshot' && msg.payload) {
        versions.note(projectId, msg.payload.versionToken);
        handlers.onStatus(true);
        handlers.onSnapshot(msg.payload, msg.reason);
      } else if (msg.type === 'session_expired') {
        es.close();
        handlers.onSessionExpired();
      } else if (msg.type === 'project_deleted') {
        es.close();
        handlers.onProjectDeleted();
      }
    } catch {
      // ignore
    }
  };

  return () => {
    es.close();
    handlers.onStatus(false);
  };
}

// --- Todos: not project content, so no project version token; each todo carries its own version ---

export function createTodoApi(
  projectId: string,
  input: { title: string; blockId?: string | null } & TodoPlacement
): Promise<Todo> {
  return apiJson<Todo>(`${proj(projectId)}/todos`, { method: 'POST', body: JSON.stringify(input) });
}

export function patchTodoApi(
  projectId: string,
  todoId: string,
  baseVersion: number,
  patch: { title?: string; done?: boolean; blockId?: string | null; move?: TodoPlacement }
): Promise<Todo> {
  return apiJson<Todo>(`${proj(projectId)}/todos/${encodeURIComponent(todoId)}`, {
    method: 'PATCH',
    headers: { 'If-Match': String(baseVersion) },
    body: JSON.stringify(patch),
  });
}

export function deleteTodoApi(projectId: string, todoId: string, baseVersion: number): Promise<{ deleted: boolean }> {
  return apiJson<{ deleted: boolean }>(`${proj(projectId)}/todos/${encodeURIComponent(todoId)}`, {
    method: 'DELETE',
    headers: { 'If-Match': String(baseVersion) },
  });
}
