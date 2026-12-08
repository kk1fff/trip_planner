import type { TravelMode } from '../../shared/types';

const BASE = 'https://www.google.com/maps';

export interface MapPoint {
  name?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
}

function hasCoords(p: MapPoint): p is MapPoint & { lat: number; lng: number } {
  return typeof p.lat === 'number' && typeof p.lng === 'number' && Number.isFinite(p.lat) && Number.isFinite(p.lng);
}

/** "name, address" (Google finds the place from its name and street address); the coordinates only when there is neither. '' when the point says nothing. */
export function pointQuery(p: MapPoint): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const raw of [p.name, p.address]) {
    const s = (raw ?? '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      parts.push(s);
    }
  }
  if (parts.length > 0) return parts.join(', ');
  return hasCoords(p) ? `${p.lat},${p.lng}` : '';
}

/** Open one place in Google Maps; null when there is nothing to look up. */
export function placeUrl(p: MapPoint): string | null {
  const q = pointQuery(p);
  return q ? `${BASE}/search/?api=1&query=${encodeURIComponent(q)}` : null;
}

const MODES: ReadonlySet<string> = new Set(['transit', 'walking', 'driving', 'bicycling']);

/** Directions between two stops; null unless a destination is known. A missing origin means "my location". */
export function directionsUrl(from: MapPoint, to: MapPoint, mode: TravelMode): string | null {
  const dest = pointQuery(to);
  if (!dest) return null;
  const origin = pointQuery(from);
  const travel = MODES.has(mode) ? mode : 'transit';
  return `${BASE}/dir/?api=1${origin ? `&origin=${encodeURIComponent(origin)}` : ''}&destination=${encodeURIComponent(dest)}&travelmode=${travel}`;
}
