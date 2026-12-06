import type { PhoneDay, PhoneNode } from '../../shared/phoneModel.js';
import { haversineKm } from '../../shared/geo.js';
import type { NowPosition } from '../../shared/tripNow.js';
import type { StoredPresence } from './presence.js';

/** A GPS fix older than this is no longer "where the user is". */
export const GPS_MAX_AGE_MS = 10 * 60_000;
/** A map view older than this says nothing about what the user is looking at. */
export const MAP_MAX_AGE_MS = 5 * 60_000;

export type LocationSource = 'gps' | 'map' | 'schedule';

export interface UserLocation {
  source: LocationSource;
  lat: number;
  lng: number;
  accuracyM: number | null;
  ageSeconds: number;
  /** The trip item closest to the point (blocks and hotels with coordinates). */
  nearest: { nodeKey: string; title: string; distanceM: number } | null;
  /** In words: what this position means and how far to trust it. */
  note: string;
}

function hasPos(n: PhoneNode): n is PhoneNode & { lat: number; lng: number } {
  return typeof n.lat === 'number' && typeof n.lng === 'number' && Number.isFinite(n.lat) && Number.isFinite(n.lng);
}

export function nearestNode(days: PhoneDay[], lat: number, lng: number): UserLocation['nearest'] {
  let best: { n: PhoneNode; km: number } | null = null;
  for (const d of days) {
    for (const n of d.nodes) {
      if (n.kind === 'transition' || !hasPos(n)) continue;
      const km = haversineKm(lat, lng, n.lat, n.lng);
      if (!best || km < best.km) best = { n, km };
    }
  }
  return best ? { nodeKey: best.n.key, title: best.n.title, distanceM: Math.round(best.km * 1000) } : null;
}

function nodeByKey(days: PhoneDay[], key: string | null): PhoneNode | null {
  if (!key) return null;
  for (const d of days) for (const n of d.nodes) if (n.key === key) return n;
  return null;
}

/**
 * Where the user is, best source first: the phone's GPS (when they turned sharing on and the
 * browser allowed it), the centre of the map they are looking at, or where the schedule says
 * they should be right now. `null` when none of those exist; the phone's timezone (in `now`) is
 * then all the agent has.
 */
export function composeUserLocation(
  stored: StoredPresence | null,
  days: PhoneDay[],
  pos: NowPosition,
  nowMs: number
): UserLocation | null {
  const finish = (
    source: LocationSource,
    lat: number,
    lng: number,
    accuracyM: number | null,
    ageMs: number,
    note: string
  ): UserLocation => ({
    source,
    lat,
    lng,
    accuracyM,
    ageSeconds: Math.max(0, Math.round(ageMs / 1000)),
    nearest: nearestNode(days, lat, lng),
    note,
  });

  if (stored) {
    const p = stored.presence;
    const reportAge = nowMs - stored.receivedAt;
    if (p.location && p.locationAt !== null && p.locationState === 'granted') {
      // The fix is as old as its own timestamp, but never fresher than the last report.
      // Age = how old the fix was when the phone sent it (phone clock vs phone clock) + time since
      // the server received that report (server clock vs server clock): immune to clock skew.
      const fixAge = Math.max(p.clientTime - p.locationAt, 0) + Math.max(reportAge, 0);
      if (fixAge <= GPS_MAX_AGE_MS) {
        return finish('gps', p.location.lat, p.location.lng, p.location.accuracyM, fixAge, 'The phone’s GPS position (the user chose to share it).');
      }
    }
    if (p.map && (p.surface === 'map' || p.surface === 'details') && p.online && reportAge <= MAP_MAX_AGE_MS) {
      return finish('map', p.map.center.lat, p.map.center.lng, null, reportAge, 'The centre of the map the user is looking at. This is where their attention is, not necessarily where they are.');
    }
  }

  // Schedule: the block in progress, else the stop they just left, else the next one.
  let node: PhoneNode | null = null;
  let note = '';
  if (pos.status === 'in') {
    node = nodeByKey(days, pos.nodeKey);
    note = 'Where the schedule says the user is right now (a block is in progress). Not a measured position.';
  } else if (pos.status === 'gap') {
    const day = days.find((d) => d.index === pos.dayIndex);
    const prev = [...(day?.nodes ?? [])].reverse().find((n) => n.startUtc !== null && n.startUtc <= nowMs && hasPos(n) && n.kind === 'activity');
    node = prev ?? nodeByKey(days, pos.nextKey);
    note = prev
      ? 'The last stop the schedule had the user at. They may be on their way to the next one. Not a measured position.'
      : 'The first stop of the day: the schedule has not started yet. Not a measured position.';
    if (prev && pos.nextKey === null) note = 'The last stop of the day. Not a measured position.';
  }
  // A transition usually has no coordinates of its own: it is between its two ends.
  if (node && node.kind === 'transition' && !hasPos(node)) {
    const end = node.from && hasPos(node.from as any) ? node.from : node.to;
    if (end && typeof end.lat === 'number' && typeof end.lng === 'number') {
      return finish('schedule', end.lat, end.lng, null, 0, 'The user is travelling between two stops according to the schedule; this is the stop they left. Not a measured position.');
    }
  }
  if (node && hasPos(node)) {
    return finish('schedule', node.lat, node.lng, null, 0, note);
  }
  return null;
}
