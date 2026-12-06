import { haversineKm } from '../../shared/geo.js';
import type { SheetLevel } from './sheet';

/** What the phone tells the server about itself (see server/domain/presence.ts). */
export type PresenceSurface = 'list' | 'map' | 'details' | 'background';

export interface MapView {
  center: { lat: number; lng: number };
  zoom: number;
  bounds: { north: number; south: number; east: number; west: number } | null;
}

export interface PresenceReport {
  surface: PresenceSurface;
  level: number;
  dayIndex: number;
  firstVisible: string | null;
  lastVisible: string | null;
  map: MapView | null;
  clientTime: number;
  timezone: string;
  online: boolean;
  location: { lat: number; lng: number; accuracyM: number | null } | null;
  /** When the phone took that fix (ms since epoch). */
  locationAt: number | null;
  locationState: LocationState;
}

/** 'off': the user has not turned sharing on. The rest is what the browser said. */
export type LocationState = 'off' | 'granted' | 'denied' | 'unavailable';

export interface Fix {
  lat: number;
  lng: number;
  accuracyM: number | null;
  at: number;
}

export function surfaceForLevel(level: SheetLevel): PresenceSurface {
  return level === 3 ? 'details' : level === 2 ? 'map' : 'list';
}

export interface Box {
  key: string;
  top: number;
  bottom: number;
}

/**
 * The first and last item the user can actually see: boxes overlapping [viewTop, viewBottom],
 * in list order. `viewBottom` should already exclude the part covered by the bottom sheet.
 */
export function visibleRange(boxes: Box[], viewTop: number, viewBottom: number): { first: string | null; last: string | null } {
  const seen = boxes.filter((b) => b.bottom > viewTop && b.top < viewBottom);
  if (seen.length === 0) return { first: null, last: null };
  return { first: seen[0].key, last: seen[seen.length - 1].key };
}

export function buildReport(input: {
  level: SheetLevel;
  dayIndex: number;
  range: { first: string | null; last: string | null };
  map: MapView | null;
  background: boolean;
  online: boolean;
  timezone: string;
  now: number;
  fix?: Fix | null;
  locationState?: LocationState;
}): PresenceReport {
  const surface: PresenceSurface = input.background ? 'background' : surfaceForLevel(input.level);
  return {
    surface,
    level: input.level,
    dayIndex: input.dayIndex,
    firstVisible: input.range.first,
    lastVisible: input.range.last,
    map: surface === 'map' || surface === 'details' ? input.map : null,
    clientTime: input.now,
    timezone: input.timezone,
    online: input.online,
    // Coordinates only travel while sharing works; anything else clears them on the server.
    location: input.locationState === 'granted' && input.fix ? { lat: input.fix.lat, lng: input.fix.lng, accuracyM: input.fix.accuracyM } : null,
    locationAt: input.locationState === 'granted' && input.fix ? input.fix.at : null,
    locationState: input.locationState ?? 'off',
  };
}

/** Everything but the clock: two reports with the same signature say the same thing. */
export function signature(r: PresenceReport): string {
  const m = r.map ? `${r.map.center.lat.toFixed(4)},${r.map.center.lng.toFixed(4)},${r.map.zoom}` : '';
  const loc = r.location ? `${r.location.lat},${r.location.lng}` : '';
  return [r.surface, r.level, r.dayIndex, r.firstVisible, r.lastVisible, m, r.online, r.locationState, loc].join('|');
}

export const MOVE_REPORT_M = 50;
export const FIX_REFRESH_MS = 60_000;

/**
 * Which position to report: the new fix only once it is more than ~50 m from the last one sent or
 * a minute has passed; otherwise the last one again (so GPS jitter does not cause reports).
 */
export function chooseFix(prev: Fix | null, next: Fix | null, nowMs: number): Fix | null {
  if (!next) return null;
  if (!prev) return next;
  const moved = haversineKm(prev.lat, prev.lng, next.lat, next.lng) * 1000 > MOVE_REPORT_M;
  return moved || nowMs - prev.at >= FIX_REFRESH_MS ? next : prev;
}
export const PRESENCE_MIN_GAP_MS = 1200;
export const PRESENCE_HEARTBEAT_MS = 60_000;
export const PRESENCE_SCROLL_DELAY_MS = 1500;
export const PRESENCE_CHANGE_DELAY_MS = 300;
