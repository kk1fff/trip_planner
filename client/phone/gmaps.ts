import type { TravelMode } from '../../shared/types';
import type { PhoneNode } from '../../shared/phoneModel.js';
import { hotelPlace, mapsPlaceQuery } from '../../shared/timezone';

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

/** The Google Maps link for a node: directions for a transition, a place search otherwise. */
export function nodeMapsLink(n: PhoneNode): { href: string; label: string } | null {
  if (n.kind === 'transition' && n.block && n.from && n.to) {
    const href = directionsUrl(
      { name: n.from.place, address: n.from.address, lat: n.from.lat, lng: n.from.lng },
      { name: n.to.place, address: n.to.address, lat: n.to.lat, lng: n.to.lng },
      n.block.travelMode
    );
    return href ? { href, label: 'Directions' } : null;
  }
  const src = n.hotel ?? n.block;
  if (!src) return null;
  const place = n.hotel ? hotelPlace(n.hotel) : n.block!.location;
  const href = placeUrl({ name: place, address: src.address, lat: src.lat, lng: src.lng });
  return href ? { href, label: 'Google Maps' } : null;
}
