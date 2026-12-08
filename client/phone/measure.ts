import type { PhoneNode } from '../../shared/phoneModel.js';
import { formatDistance, haversineMeters, type DistanceUnit } from '../distance';

export interface Spot {
  /** Identity of what was tapped (a stop key or a place id), so the same pin can't be both ends. */
  id: string;
  lat: number;
  lng: number;
}

/**
 * Tap pins to measure. The first tap picks the start, the second the end; a third starts over from that pin.
 * Tapping the start again clears it.
 */
export function pickSpot(picks: Spot[], tapped: Spot): Spot[] {
  if (picks.length === 1 && picks[0].id === tapped.id) return [];
  if (picks.length >= 2) return [tapped];
  return [...picks, tapped];
}

/** Straight-line distance only (routes and times are Google Maps' job). */
export function lineDistance(a: { lat: number; lng: number }, b: { lat: number; lng: number }, unit: DistanceUnit = 'metric'): string {
  return formatDistance(haversineMeters([a.lat, a.lng], [b.lat, b.lng]), unit);
}

const isPos = (p: { lat: number | null; lng: number | null } | null | undefined): p is { lat: number; lng: number } =>
  !!p && typeof p.lat === 'number' && typeof p.lng === 'number' && Number.isFinite(p.lat) && Number.isFinite(p.lng);

/** The two ends of a transition, when both have coordinates (else null: nothing to draw or measure). */
export function transitionEnds(n: PhoneNode | null): { from: { lat: number; lng: number }; to: { lat: number; lng: number } } | null {
  if (!n || n.kind !== 'transition' || !isPos(n.from) || !isPos(n.to)) return null;
  return { from: { lat: n.from.lat, lng: n.from.lng }, to: { lat: n.to.lat, lng: n.to.lng } };
}
