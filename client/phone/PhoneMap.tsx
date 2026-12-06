import React, { useEffect, useRef } from 'react';
import L from 'leaflet';
import { Maximize2, WifiOff } from 'lucide-react';
import type { PhoneNode } from '../../shared/phoneModel.js';
import type { MapView } from './presence';
import { CATEGORY_COLOR, TRANSITION_COLOR } from './theme';

interface Props {
  /** The nodes of the day being shown, in order. */
  dayNodes: PhoneNode[];
  selected: PhoneNode | null;
  /** Offline: no tile layer, just the saved pins and route on a plain background. */
  offline: boolean;
  onSelect: (key: string) => void;
  /** The visible area changed (after panning/zooming settled). */
  onViewChange?: (v: MapView) => void;
}

const hasPos = <T extends { lat: number | null; lng: number | null }>(n: T): n is T & { lat: number; lng: number } =>
  typeof n.lat === 'number' && typeof n.lng === 'number' && Number.isFinite(n.lat) && Number.isFinite(n.lng);

function pinHtml(label: string, color: string, selected: boolean): string {
  const size = selected ? 30 : 22;
  const ring = selected ? '0 0 0 4px rgba(16,185,129,.35),' : '';
  const border = selected ? '#10b981' : '#fff';
  // label is a number or a letter we generate: never user text.
  return `<div style="width:${size}px;height:${size}px;border-radius:9999px;background:${color};border:3px solid ${border};box-shadow:${ring}0 1px 4px rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;color:#fff;font:700 ${selected ? 13 : 11}px system-ui">${label}</div>`;
}

/**
 * The phone's map. Same Leaflet + OpenStreetMap raster tiles the desktop uses as its fallback, but
 * with no drawing, travel-mode or snapshot-upload chrome. Offline it simply has no tiles: pins and
 * route lines still draw from the saved coordinates.
 */
export const PhoneMap: React.FC<Props> = ({ dayNodes, selected, offline, onSelect, onViewChange }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const tileRef = useRef<L.TileLayer | null>(null);
  const layerRef = useRef<L.LayerGroup | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onViewRef = useRef(onViewChange);
  onViewRef.current = onViewChange;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const map = L.map(el, { center: [35.6812, 139.7671], zoom: 12, zoomControl: false, attributionControl: false });
    mapRef.current = map;
    layerRef.current = L.layerGroup().addTo(map);
    const report = () => {
      const c = map.getCenter();
      const b = map.getBounds();
      onViewRef.current?.({
        center: { lat: c.lat, lng: c.lng },
        zoom: map.getZoom(),
        bounds: { north: b.getNorth(), south: b.getSouth(), east: b.getEast(), west: b.getWest() },
      });
    };
    map.on('moveend', report);
    const ro = new ResizeObserver(() => map.invalidateSize({ animate: false }));
    ro.observe(el);
    return () => {
      ro.disconnect();
      map.remove();
      mapRef.current = null;
      layerRef.current = null;
      tileRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (offline) {
      if (tileRef.current) {
        map.removeLayer(tileRef.current);
        tileRef.current = null;
      }
    } else if (!tileRef.current) {
      tileRef.current = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, crossOrigin: 'anonymous' }).addTo(map);
    }
  }, [offline]);

  const selKey = selected?.key ?? null;
  const dayKey = dayNodes.map((n) => `${n.key}:${n.lat},${n.lng}`).join('|');

  const fitDay = (animate: boolean) => {
    const map = mapRef.current;
    if (!map) return;
    const pts = dayNodes.filter(hasPos).map((n) => L.latLng(n.lat, n.lng));
    if (pts.length === 0) return;
    if (pts.length === 1) map.setView(pts[0], 15, { animate });
    else map.fitBounds(L.latLngBounds(pts), { padding: [36, 36], animate });
  };

  // Pins + route for the day, the selected item emphasised.
  useEffect(() => {
    const map = mapRef.current;
    const group = layerRef.current;
    if (!map || !group) return;
    group.clearLayers();
    const stops = dayNodes.filter((n) => n.kind !== 'transition' && hasPos(n));
    if (stops.length > 1) {
      L.polyline(stops.map((n) => [n.lat as number, n.lng as number] as [number, number]), {
        color: TRANSITION_COLOR, weight: 3.5, opacity: 0.8, dashArray: '1 8', lineCap: 'round', interactive: false,
      }).addTo(group);
    }
    if (selected?.kind === 'transition' && selected.from && selected.to && hasPos(selected.from) && hasPos(selected.to)) {
      L.polyline([[selected.from.lat, selected.from.lng], [selected.to.lat, selected.to.lng]], {
        color: '#10b981', weight: 5, opacity: 0.95, lineCap: 'round', interactive: false,
      }).addTo(group);
    }
    for (const n of stops) {
      const isSel = n.key === selKey;
      const color = n.kind === 'activity' ? CATEGORY_COLOR[n.block?.category ?? 'other'] : CATEGORY_COLOR.hotel;
      const label = n.kind === 'activity' ? String(n.ordinal ?? '') : 'H';
      const size = isSel ? 30 : 22;
      const marker = L.marker([n.lat as number, n.lng as number], {
        icon: L.divIcon({ className: 'trip-pin-icon', html: pinHtml(label, color, isSel), iconSize: [size, size], iconAnchor: [size / 2, size / 2] }),
        title: n.title,
        keyboard: true,
        zIndexOffset: isSel ? 1000 : 0,
      });
      marker.on('click', () => onSelectRef.current(n.key));
      marker.addTo(group);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dayKey, selKey]);

  // Centre on the selected item (or the day's route when the item has no position).
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let target: { lat: number; lng: number } | null = null;
    if (selected && hasPos(selected)) target = selected;
    else if (selected?.kind === 'transition' && selected.from && selected.to && hasPos(selected.from) && hasPos(selected.to)) {
      target = { lat: (selected.from.lat + selected.to.lat) / 2, lng: (selected.from.lng + selected.to.lng) / 2 };
    }
    if (target) map.setView([target.lat, target.lng], Math.max(map.getZoom(), 14), { animate: !reduce });
    else fitDay(!reduce);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selKey, dayKey]);

  return (
    <div className="absolute inset-0 bg-slate-200" data-testid="phone-map">
      <div ref={containerRef} className="absolute inset-0" data-testid="phone-map-canvas" />
      {offline && (
        <span
          data-testid="phone-map-offline-note"
          className="absolute left-2 top-2 z-[500] inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-white/95 px-2 py-1 text-[11px] text-amber-700"
        >
          <WifiOff className="w-3 h-3" />
          Map tiles unavailable offline · pins &amp; route only
        </span>
      )}
      <button
        type="button"
        aria-label="Fit the whole day"
        onClick={() => fitDay(true)}
        className="absolute right-2 top-2 z-[500] w-10 h-10 grid place-items-center rounded-xl border border-slate-300 bg-white/95 text-slate-700 cursor-pointer"
      >
        <Maximize2 className="w-4 h-4" />
      </button>
      {!offline && (
        <span className="absolute left-1.5 bottom-1 z-[500] rounded bg-white/70 px-1 text-[9px] text-slate-500">© OpenStreetMap</span>
      )}
    </div>
  );
};
