// Pure helpers for the one-handed zoom gesture (kept free of Leaflet so they can be unit tested).

/** Screen pixels of vertical drag per zoom level. */
export const ZOOM_PX_PER_LEVEL = 90;
export const DOUBLE_TAP_MS = 300;
export const DOUBLE_TAP_SLOP_PX = 30;
/** A touch that moves less than this is a tap. */
export const TAP_SLOP_PX = 8;

export interface TapPoint {
  t: number;
  x: number;
  y: number;
}

/** Is `now` the second tap of a double tap that started at `prev`? */
export function isSecondTap(prev: TapPoint | null, now: TapPoint): boolean {
  if (!prev) return false;
  return now.t - prev.t <= DOUBLE_TAP_MS && Math.hypot(now.x - prev.x, now.y - prev.y) <= DOUBLE_TAP_SLOP_PX;
}

/** Dragging down zooms in, up zooms out (like Google Maps); clamped to the map's limits. */
export function zoomFromDrag(startZoom: number, dy: number, min: number, max: number, pxPerLevel = ZOOM_PX_PER_LEVEL): number {
  const z = startZoom + dy / pxPerLevel;
  return Math.min(max, Math.max(min, z));
}
