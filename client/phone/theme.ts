import type { BlockCategory, TravelMode } from '../../shared/types';

/** Left-border colours, matching CATEGORY_BORDER in the desktop schedule grid. */
export const CATEGORY_COLOR: Record<BlockCategory, string> = {
  sightseeing: '#3b82f6',
  food: '#f59e0b',
  activity: '#8b5cf6',
  hotel: '#f43f5e',
  other: '#94a3b8',
};
export const TRANSITION_COLOR = '#6366f1';

export const CATEGORY_LABEL: Record<BlockCategory, string> = {
  sightseeing: 'Sightseeing',
  food: 'Food',
  activity: 'Activity',
  hotel: 'Hotel',
  other: 'Other',
};

export const MODE_LABEL: Record<TravelMode, string> = {
  transit: 'Transit',
  walking: 'Walk',
  driving: 'Drive',
  bicycling: 'Bike',
};

export function durationText(startUtc: number, endUtc: number): string {
  const m = Math.max(0, Math.round((endUtc - startUtc) / 60000));
  if (m < 60) return `${m}m`;
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 60)}h`;
}
