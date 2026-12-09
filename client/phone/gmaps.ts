import type { TravelMode } from '../../shared/types';
import { mapsPlaceQuery } from '../../shared/timezone';

const BASE = 'https://www.google.com/maps';

export interface MapPoint {
  name?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
}

/** Place + address (never a title); the coordinates only when there is neither. '' when the point says nothing. */
export function pointQuery(p: MapPoint): string {
  return mapsPlaceQuery({ location: p.name, address: p.address, lat: p.lat, lng: p.lng });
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
