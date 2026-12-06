import { isValidTimezone } from '../../shared/timezone.js';

/**
 * What a phone reports about itself while the app is open ("presence"). It is the agent's view
 * of the user: what is on screen and, if the user allowed it, where they are. Coordinates are
 * held only in the session row (never in version history or logs), ignored by the agent view once
 * stale, and replaced by the next report (an "off" report clears them); they go with the session.
 */

export type PresenceSurface = 'list' | 'map' | 'details' | 'background';
export type LocationState = 'granted' | 'denied' | 'unavailable' | 'off';

export interface PresenceMap {
  center: { lat: number; lng: number };
  zoom: number;
  bounds: { north: number; south: number; east: number; west: number } | null;
}

export interface PresenceLocation {
  lat: number;
  lng: number;
  accuracyM: number | null;
}

export interface Presence {
  device: 'phone';
  surface: PresenceSurface;
  level: number;
  dayIndex: number;
  firstVisible: string | null;
  lastVisible: string | null;
  map: PresenceMap | null;
  /** The phone's clock when it sent this (ms since epoch). */
  clientTime: number;
  /** The phone's own IANA zone. */
  timezone: string;
  location: PresenceLocation | null;
  /** When the phone took that fix (ms since epoch); only with a location. */
  locationAt: number | null;
  locationState: LocationState;
  /** False when the phone said it is offline. */
  online: boolean;
}

export interface StoredPresence {
  presence: Presence;
  /** Server time the report arrived (ms since epoch). */
  receivedAt: number;
}

export const MAX_PRESENCE_BODY_BYTES = 2048;

function num(v: unknown, min: number, max: number, label: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new Error(`Invalid ${label}.`);
  }
  return v;
}

function key(v: unknown, valid: Set<string>): string | null {
  return typeof v === 'string' && valid.has(v) ? v : null;
}

/** Validates a presence report. Unknown node keys are dropped; bad numbers reject the request. */
export function normalizePresence(raw: unknown, validKeys: Set<string>, nowMs: number): Presence {
  if (!raw || typeof raw !== 'object') throw new Error('Presence must be an object.');
  const r = raw as Record<string, unknown>;
  const surface = (['list', 'map', 'details', 'background'] as const).find((s) => s === r.surface);
  if (!surface) throw new Error('Invalid surface.');
  const locationState = (['granted', 'denied', 'unavailable', 'off'] as const).find((s) => s === r.locationState) ?? 'off';
  const timezone = typeof r.timezone === 'string' && isValidTimezone(r.timezone) ? r.timezone : 'UTC';

  let map: PresenceMap | null = null;
  if (r.map && typeof r.map === 'object') {
    const m = r.map as Record<string, any>;
    const c = m.center ?? {};
    const b = m.bounds;
    map = {
      center: { lat: num(c.lat, -90, 90, 'map latitude'), lng: num(c.lng, -180, 180, 'map longitude') },
      zoom: num(m.zoom, 0, 24, 'map zoom'),
      bounds:
        b && typeof b === 'object'
          ? {
              north: num(b.north, -90, 90, 'bounds'),
              south: num(b.south, -90, 90, 'bounds'),
              east: num(b.east, -180, 180, 'bounds'),
              west: num(b.west, -180, 180, 'bounds'),
            }
          : null,
    };
  }

  // Coordinates count only when the browser said it granted them.
  let location: PresenceLocation | null = null;
  let locationAt: number | null = null;
  if (locationState === 'granted' && r.location && typeof r.location === 'object') {
    const l = r.location as Record<string, unknown>;
    location = {
      lat: num(l.lat, -90, 90, 'latitude'),
      lng: num(l.lng, -180, 180, 'longitude'),
      accuracyM: typeof l.accuracyM === 'number' && Number.isFinite(l.accuracyM) ? Math.max(0, Math.round(l.accuracyM)) : null,
    };
    // The fix time is the phone's claim; never trust a time in the future.
    const at = typeof r.locationAt === 'number' && Number.isFinite(r.locationAt) ? r.locationAt : nowMs;
    locationAt = Math.min(at, nowMs);
  }

  return {
    device: 'phone',
    surface,
    level: Math.round(num(r.level ?? 0, 0, 3, 'level')),
    dayIndex: Math.round(num(r.dayIndex ?? 0, 0, 1000, 'dayIndex')),
    firstVisible: key(r.firstVisible, validKeys),
    lastVisible: key(r.lastVisible, validKeys),
    map,
    clientTime: num(r.clientTime ?? nowMs, 0, 8.64e15, 'clientTime'),
    timezone,
    location,
    locationAt,
    locationState,
    online: r.online !== false,
  };
}
