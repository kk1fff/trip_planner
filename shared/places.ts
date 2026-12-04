import type { BlockPlace, PlaceType } from './types.js';

export const PLACE_TYPE_IDS: PlaceType[] = [
  'restaurant',
  'cafe',
  'shop',
  'activity',
  'sight',
  'other',
];

export const MAX_PLACES_PER_BLOCK = 50;

function coord(v: unknown, min: number, max: number): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function genPlaceId(): string {
  return `pl_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Coerce untrusted input (REST body, MCP args, stored JSON) into a clean place list.
 * Unknown types fall back to 'other'; missing ids are generated; duplicate ids are re-issued.
 */
export function normalizePlaces(input: unknown): BlockPlace[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: BlockPlace[] = [];
  for (const raw of input.slice(0, MAX_PLACES_PER_BLOCK)) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    let id = typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 64) : '';
    if (!id || seen.has(id)) id = genPlaceId();
    seen.add(id);
    out.push({
      id,
      type: PLACE_TYPE_IDS.includes(r.type as PlaceType) ? (r.type as PlaceType) : 'other',
      title: typeof r.title === 'string' ? r.title.trim().slice(0, 200) : '',
      address: typeof r.address === 'string' ? r.address.trim().slice(0, 300) : '',
      lat: coord(r.lat, -90, 90),
      lng: coord(r.lng, -180, 180),
    });
  }
  return out;
}

export function parsePlacesJson(raw: unknown): BlockPlace[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    return normalizePlaces(JSON.parse(raw));
  } catch {
    return [];
  }
}
