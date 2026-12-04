import { useSyncExternalStore } from 'react';
import type { PlaceType } from '../shared/types';

export const PLACE_TYPES: Array<{ id: PlaceType; label: string }> = [
  { id: 'restaurant', label: 'Restaurant' },
  { id: 'cafe', label: 'Cafe' },
  { id: 'shop', label: 'Shop' },
  { id: 'activity', label: 'Activity' },
  { id: 'sight', label: 'Sight' },
  { id: 'other', label: 'Other' },
];

// Hover link between the places list rows and the map markers (UI-only, not persisted).
let hoveredId: string | null = null;
const listeners = new Set<() => void>();
export function setHoveredPlace(id: string | null) {
  if (hoveredId === id) return;
  hoveredId = id;
  listeners.forEach((l) => l());
}
export function useHoveredPlace(): string | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => hoveredId
  );
}
