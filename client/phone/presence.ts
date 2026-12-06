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
  locationState: 'off';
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
    locationState: 'off',
  };
}

/** Everything but the clock: two reports with the same signature say the same thing. */
export function signature(r: PresenceReport): string {
  const m = r.map ? `${r.map.center.lat.toFixed(4)},${r.map.center.lng.toFixed(4)},${r.map.zoom}` : '';
  return [r.surface, r.level, r.dayIndex, r.firstVisible, r.lastVisible, m, r.online, r.locationState].join('|');
}

export const PRESENCE_MIN_GAP_MS = 1200;
export const PRESENCE_HEARTBEAT_MS = 60_000;
export const PRESENCE_SCROLL_DELAY_MS = 1500;
export const PRESENCE_CHANGE_DELAY_MS = 300;
