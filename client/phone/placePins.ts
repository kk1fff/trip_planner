import type { BlockPlace } from '../../shared/types';
import type { PhoneNode } from '../../shared/phoneModel.js';

/** A place that can be drawn: it has real coordinates. */
export type PinnablePlace = BlockPlace & { lat: number; lng: number };

export const hasCoords = (p: BlockPlace): p is PinnablePlace =>
  typeof p.lat === 'number' && typeof p.lng === 'number' && Number.isFinite(p.lat) && Number.isFinite(p.lng);

/**
 * The places the map shows for the selection. Same rule as the desktop: only when the selection is a single
 * activity (never a transition, a hotel, or nothing selected).
 */
export function placesForNode(node: PhoneNode | null): BlockPlace[] {
  if (!node || node.kind !== 'activity' || !node.block) return [];
  return node.block.places ?? [];
}

/** 1-based number of a place in its block's order (the number printed on its pin and its row). */
export function placeNumber(places: BlockPlace[], id: string): number {
  return places.findIndex((p) => p.id === id) + 1;
}

const KEY = 'tripcanvas.phone.showPlaces';

/** Remembered per phone; on by default. */
export function loadShowPlaces(storage?: Pick<Storage, 'getItem'>): boolean {
  try {
    const s = storage ?? localStorage;
    return s.getItem(KEY) !== '0';
  } catch {
    return true;
  }
}

export function saveShowPlaces(on: boolean, storage?: Pick<Storage, 'setItem'>): void {
  try {
    (storage ?? localStorage).setItem(KEY, on ? '1' : '0');
  } catch {
    /* private mode / full: the choice just isn't remembered */
  }
}
