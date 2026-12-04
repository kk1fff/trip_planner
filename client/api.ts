import type {
  AppSnapshot,
  BlockCategory,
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
  TravelMode,
  TripBlock,
  VersionActor,
} from '../shared/types';

const STORAGE_KEY = 'tripcanvas_session_id';

export function sanitizeClientSessionKey(raw: string | undefined | null): string {
  return String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 64);
}

export function generateSessionKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `sess_${hex}`;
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

export function getInitialSessionKey(): string {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = sanitizeClientSessionKey(params.get('session'));
  if (fromUrl) {
    safeStorageSet(STORAGE_KEY, fromUrl);
    syncUrlSession(fromUrl);
    return fromUrl;
  }
  const fromStorage = sanitizeClientSessionKey(safeStorageGet(STORAGE_KEY));
  if (fromStorage) {
    syncUrlSession(fromStorage);
    return fromStorage;
  }
  const fresh = generateSessionKey();
  safeStorageSet(STORAGE_KEY, fresh);
  syncUrlSession(fresh);
  return fresh;
}

export function syncUrlSession(sessionId: string): void {
  const clean = sanitizeClientSessionKey(sessionId);
  if (!clean) return;
  safeStorageSet(STORAGE_KEY, clean);
  const url = new URL(window.location.href);
  url.searchParams.set('session', clean);
  window.history.replaceState({}, '', url.toString());
}

async function apiJson<T>(url: string, init?: RequestInit, sessionId?: string): Promise<T> {
  const mergedHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(sessionId ? { 'X-Session-Id': sanitizeClientSessionKey(sessionId) } : {}),
  };

  if (init?.headers) {
    const extra = new Headers(init.headers);
    extra.forEach((v, k) => {
      mergedHeaders[k] = v;
    });
  }

  const res = await fetch(url, {
    ...init,
    headers: mergedHeaders,
  });

  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) msg = body.error;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export function fetchSnapshot(sessionId: string, preferredTz?: string): Promise<AppSnapshot> {
  const clean = sanitizeClientSessionKey(sessionId);
  const qs = preferredTz ? `?tz=${encodeURIComponent(preferredTz)}` : '';
  return apiJson<AppSnapshot>(
    `/api/sessions/${encodeURIComponent(clean)}/snapshot${qs}`,
    undefined,
    clean
  );
}

export type MapSnapshotMeta = Omit<MapSnapshotRecord, 'imageBase64'>;

export function uploadMapSnapshotApi(
  sessionId: string,
  payload: {
    projectId: string;
    imageBase64: string;
    width: number;
    height: number;
    zoom: number;
    center: { lat: number; lng: number };
    bounds: MapViewportBounds;
    drawings: MapDrawingStroke[];
  }
): Promise<{ ok: boolean; updatedAt: string; drawingCount: number }> {
  const clean = sanitizeClientSessionKey(sessionId);
  return apiJson(
    `/api/sessions/${encodeURIComponent(clean)}/map-snapshot`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    clean
  );
}

export async function fetchMapSnapshotMetaApi(
  sessionId: string,
  projectId?: string
): Promise<MapSnapshotMeta | null> {
  const clean = sanitizeClientSessionKey(sessionId);
  const params = new URLSearchParams({ includeImage: '0' });
  if (projectId) params.set('projectId', projectId);
  const res = await apiJson<{ snapshot: MapSnapshotMeta | null }>(
    `/api/sessions/${encodeURIComponent(clean)}/map-snapshot?${params.toString()}`,
    undefined,
    clean
  );
  return res.snapshot ?? null;
}

export function patchSessionState(
  sessionId: string,
  patch: {
    activeProjectId?: string;
    displayTimezone?: string;
    hotelTzPolicy?: HotelTzPolicy;
    selectedNodes?: string[];
    activeBlockId?: string | null;
  }
): Promise<unknown> {
  const clean = sanitizeClientSessionKey(sessionId);
  return apiJson(
    `/api/sessions/${encodeURIComponent(clean)}/state`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
    clean
  );
}

export function createProjectApi(
  sessionId: string,
  input: {
    name?: string;
    description?: string;
    homeTimezone?: string;
    startDate?: string;
    numDays?: number;
    dates?: string[];
  }
): Promise<Project> {
  const clean = sanitizeClientSessionKey(sessionId);
  return apiJson<Project>(
    `/api/sessions/${encodeURIComponent(clean)}/projects`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
    clean
  );
}

export function updateProjectApi(
  sessionId: string,
  projectId: string,
  patch: {
    name?: string;
    description?: string;
    homeTimezone?: string;
    dates?: string[];
  }
): Promise<Project> {
  return apiJson<Project>(
    `/api/projects/${encodeURIComponent(projectId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
    sessionId
  );
}

export function deleteProjectApi(sessionId: string, projectId: string): Promise<void> {
  const clean = sanitizeClientSessionKey(sessionId);
  return apiJson(
    `/api/sessions/${encodeURIComponent(clean)}/projects/${encodeURIComponent(projectId)}`,
    { method: 'DELETE' },
    clean
  );
}

export function createBlockApi(
  sessionId: string,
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
  }
): Promise<TripBlock> {
  return apiJson<TripBlock>(
    `/api/projects/${encodeURIComponent(projectId)}/blocks`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
    sessionId
  );
}

export function updateBlockApi(
  sessionId: string,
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
    action: 'update_block' | 'move_block' | 'resize_block';
  }>
): Promise<TripBlock> {
  return apiJson<TripBlock>(
    `/api/blocks/${encodeURIComponent(blockId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
    sessionId
  );
}

export function deleteBlockApi(sessionId: string, blockId: string): Promise<void> {
  return apiJson(
    `/api/blocks/${encodeURIComponent(blockId)}`,
    { method: 'DELETE' },
    sessionId
  );
}

export function upsertHotelApi(
  sessionId: string,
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
  return apiJson<DayHotel>(
    `/api/projects/${encodeURIComponent(projectId)}/hotels`,
    {
      method: 'PUT',
      body: JSON.stringify(input),
    },
    sessionId
  );
}

export function deleteHotelApi(sessionId: string, hotelId: string): Promise<void> {
  return apiJson(
    `/api/hotels/${encodeURIComponent(hotelId)}`,
    { method: 'DELETE' },
    sessionId
  );
}

// --- Version History & Checkpoints ---

export function listVersionsApi(
  sessionId: string,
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
    undefined,
    sessionId
  );
}

export function getVersionDetailApi(
  sessionId: string,
  projectId: string,
  versionId: string
): Promise<ProjectVersionDetail> {
  return apiJson<ProjectVersionDetail>(
    `/api/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}`,
    undefined,
    sessionId
  );
}

export function saveCheckpointApi(
  sessionId: string,
  projectId: string,
  input: { checkpointName: string | null; versionId?: string }
): Promise<ProjectVersionSummary> {
  return apiJson<ProjectVersionSummary>(
    `/api/projects/${encodeURIComponent(projectId)}/checkpoints`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
    sessionId
  );
}

export function restoreVersionApi(
  sessionId: string,
  projectId: string,
  versionId: string,
  action: 'restore_version' | 'undo' | 'redo' = 'restore_version'
): Promise<{ restoredVersion: ProjectVersionSummary; newVersion: ProjectVersionSummary }> {
  return apiJson(
    `/api/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/restore`,
    { method: 'POST', body: JSON.stringify({ action }) },
    sessionId
  );
}

export function branchVersionApi(
  sessionId: string,
  projectId: string,
  versionId: string,
  name?: string
): Promise<Project> {
  return apiJson<Project>(
    `/api/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/branch`,
    {
      method: 'POST',
      body: JSON.stringify(name ? { name } : {}),
    },
    sessionId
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

export function subscribeSessionEvents(
  sessionId: string,
  preferredTz: string,
  onSnapshot: (snap: AppSnapshot, reason?: string) => void,
  onStatus: (connected: boolean) => void
): () => void {
  const clean = sanitizeClientSessionKey(sessionId);
  const url = `/api/events?session=${encodeURIComponent(clean)}&tz=${encodeURIComponent(preferredTz)}`;
  const es = new EventSource(url);

  es.onopen = () => onStatus(true);
  es.onerror = () => onStatus(false);
  es.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data) as { type: string; reason?: string; payload: AppSnapshot };
      if (msg.type === 'snapshot' && msg.payload) {
        onStatus(true);
        onSnapshot(msg.payload, msg.reason);
      }
    } catch {
      // ignore
    }
  };

  return () => {
    es.close();
    onStatus(false);
  };
}
