import L from 'leaflet';

export { DOUBLE_TAP_MS, DOUBLE_TAP_SLOP_PX, TAP_SLOP_PX, ZOOM_PX_PER_LEVEL, isSecondTap, zoomFromDrag, type TapPoint } from './zoomMath';
import { TAP_SLOP_PX, isSecondTap, zoomFromDrag, type TapPoint } from './zoomMath';

/**
 * One-handed zoom: tap, then touch again and drag (double-tap-and-drag). A double tap without a drag zooms in one
 * level. Needs `zoomSnap: 0` on the map so the zoom can follow the finger. Returns a function that removes it.
 */
export function attachOneHandZoom(map: L.Map, onActive?: (active: boolean) => void): () => void {
  const el = map.getContainer();
  let last: TapPoint | null = null;
  let down: TapPoint | null = null;
  let mode: { startY: number; startZoom: number; anchor: L.Point; moved: boolean } | null = null;

  const end = () => {
    if (mode) {
      map.dragging.enable();
      mode = null;
      onActive?.(false);
    }
  };

  const onStart = (e: TouchEvent) => {
    if (e.touches.length !== 1) {
      end();
      last = null;
      down = null;
      return;
    }
    const target = e.target as Element | null;
    // Pins and controls keep their own tap behaviour.
    if (target?.closest?.('.leaflet-marker-icon, .leaflet-control, button, a')) {
      last = null;
      down = null;
      return;
    }
    const t = e.touches[0];
    const now: TapPoint = { t: e.timeStamp || Date.now(), x: t.clientX, y: t.clientY };
    if (isSecondTap(last, now)) {
      const rect = el.getBoundingClientRect();
      mode = { startY: t.clientY, startZoom: map.getZoom(), anchor: L.point(t.clientX - rect.left, t.clientY - rect.top), moved: false };
      last = null;
      down = null;
      map.dragging.disable();
      onActive?.(true);
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    down = now;
  };

  const onMove = (e: TouchEvent) => {
    if (!mode) {
      if (down && e.touches[0] && Math.hypot(e.touches[0].clientX - down.x, e.touches[0].clientY - down.y) > TAP_SLOP_PX) down = null;
      return;
    }
    e.preventDefault();
    const dy = e.touches[0].clientY - mode.startY;
    if (Math.abs(dy) > TAP_SLOP_PX) mode.moved = true;
    if (!mode.moved) return;
    map.setZoomAround(mode.anchor, zoomFromDrag(mode.startZoom, dy, map.getMinZoom(), map.getMaxZoom()), { animate: false });
  };

  const onEnd = (e: TouchEvent) => {
    if (mode) {
      e.preventDefault();
      if (!mode.moved) map.setZoomAround(mode.anchor, Math.min(map.getMaxZoom(), map.getZoom() + 1), { animate: true });
      end();
      return;
    }
    if (down) {
      last = down; // a clean tap: the next touch may complete a double tap
      down = null;
    }
  };

  const opts = { capture: true, passive: false } as const;
  el.addEventListener('touchstart', onStart, opts);
  el.addEventListener('touchmove', onMove, opts);
  el.addEventListener('touchend', onEnd, opts);
  el.addEventListener('touchcancel', () => {
    end();
    last = null;
    down = null;
  }, opts);
  return () => {
    el.removeEventListener('touchstart', onStart, opts);
    el.removeEventListener('touchmove', onMove, opts);
    el.removeEventListener('touchend', onEnd, opts);
    end();
  };
}
