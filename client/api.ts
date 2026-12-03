import type {
  AppSnapshot,
  BlockCategory,
  BlockKind,
  DayHotel,
  HotelSlot,
  HotelTzPolicy,
  Project,
  TravelMode,
  TripBlock,
} from '../shared/types';

const STORAGE_KEY = 'tripcanvas_session_id';

export function generateSessionKey(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `sess_${hex}`;
}

export function getInitialSessionKey(): string {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get('session')?.trim();
  if (fromUrl) {
    localStorage.setItem(STORAGE_KEY, fromUrl);
    return fromUrl;
  }
  const fromStorage = localStorage.getItem(STORAGE_KEY)?.trim();
  if (fromStorage) {
    syncUrlSession(fromStorage);
    return fromStorage;
  }
  const fresh = generateSessionKey();
  localStorage.setItem(STORAGE_KEY, fresh);
  syncUrlSession(fresh);
  return fresh;
}

export function syncUrlSession(sessionId: string): void {
  localStorage.setItem(STORAGE_KEY, sessionId);
  const url = new URL(window.location.href);
  url.searchParams.set('session', sessionId);
  window.history.replaceState({}, '', url.toString());
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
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
  const qs = preferredTz ? `?tz=${encodeURIComponent(preferredTz)}` : '';
  return apiJson<AppSnapshot>(`/api/sessions/${encodeURIComponent(sessionId)}/snapshot${qs}`);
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
  return apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/state`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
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
  return apiJson<Project>(`/api/sessions/${encodeURIComponent(sessionId)}/projects`, {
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
  return apiJson<Project>(`/api/projects/${encodeURIComponent(projectId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteProjectApi(sessionId: string, projectId: string): Promise<void> {
  return apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/projects/${encodeURIComponent(projectId)}`, {
    method: 'DELETE',
  });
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
  }
): Promise<TripBlock> {
  return apiJson<TripBlock>(`/api/projects/${encodeURIComponent(projectId)}/blocks`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateBlockApi(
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
  }>
): Promise<TripBlock> {
  return apiJson<TripBlock>(`/api/blocks/${encodeURIComponent(blockId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteBlockApi(blockId: string): Promise<void> {
  return apiJson(`/api/blocks/${encodeURIComponent(blockId)}`, {
    method: 'DELETE',
  });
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
  return apiJson<DayHotel>(`/api/projects/${encodeURIComponent(projectId)}/hotels`, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

export function deleteHotelApi(hotelId: string): Promise<void> {
  return apiJson(`/api/hotels/${encodeURIComponent(hotelId)}`, {
    method: 'DELETE',
  });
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
  const url = `/api/events?session=${encodeURIComponent(sessionId)}&tz=${encodeURIComponent(preferredTz)}`;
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
