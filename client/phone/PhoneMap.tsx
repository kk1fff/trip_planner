import React, { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import { renderToStaticMarkup } from 'react-dom/server';
import { MapPin, Maximize2, Ruler, WifiOff } from 'lucide-react';
import type { BlockPlace } from '../../shared/types';
import { PLACE_ICONS } from '../components/BlockPlaces';
import { hasCoords, placeNumber } from './placePins';
import { attachBaseLayer, type BaseLayer } from './baseMap';
import { attachOneHandZoom } from './oneHandZoom';
import { lineDistance, pickSpot, transitionEnds, type Spot } from './measure';
import { loadDistanceUnit } from '../distance';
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
  /** Places of the selected activity (empty for anything else). */
  places?: BlockPlace[];
  showPlaces?: boolean;
  onTogglePlaces?: () => void;
  /** The place the user picked (pin or list row), highlighted and centred. */
  focusedPlaceId?: string | null;
  onPlacePick?: (id: string) => void;
  /** Where the user is (only when they share their location). */
  youPos?: { lat: number; lng: number } | null;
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
export const PhoneMap: React.FC<Props> = ({ dayNodes, selected, offline, onSelect, onViewChange, places = [], showPlaces = true, onTogglePlaces, focusedPlaceId = null, onPlacePick, youPos = null }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const baseRef = useRef<BaseLayer | null>(null);
  const measureLayerRef = useRef<L.LayerGroup | null>(null);
  const [measureOn, setMeasureOn] = useState(false);
  const [picks, setPicks] = useState<Spot[]>([]);
  const measureOnRef = useRef(false);
  measureOnRef.current = measureOn;
  const pickRef = useRef<(s: Spot) => void>(() => {});
  pickRef.current = (sp) => setPicks((cur) => pickSpot(cur, sp));
  const layerRef = useRef<L.LayerGroup | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const placesLayerRef = useRef<L.LayerGroup | null>(null);
  const onPickRef = useRef(onPlacePick);
  onPickRef.current = onPlacePick;
  const refitTransitionRef = useRef<() => void>(() => {});
  const onViewRef = useRef(onViewChange);
  onViewRef.current = onViewChange;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const map = L.map(el, { center: [35.6812, 139.7671], zoom: 12, zoomControl: false, attributionControl: false, zoomSnap: 0, doubleClickZoom: false, minZoom: 1, maxZoom: 19 });
    let zooming = false;
    const detachZoom = attachOneHandZoom(map, (active) => {
      zooming = active;
      if (!active) report();
    });
    mapRef.current = map;
    layerRef.current = L.layerGroup().addTo(map);
    placesLayerRef.current = L.layerGroup().addTo(map);
    measureLayerRef.current = L.layerGroup().addTo(map);
    const report = () => {
      if (zooming) return; // a one-hand zoom reports once, when the finger lifts
      const c = map.getCenter();
      const b = map.getBounds();
      onViewRef.current?.({
        center: { lat: c.lat, lng: c.lng },
        zoom: map.getZoom(),
        bounds: { north: b.getNorth(), south: b.getSouth(), east: b.getEast(), west: b.getWest() },
      });
    };
    map.on('moveend', report);
    // The sheet changing height resizes the map: keep a selected transition's two ends in view.
    let lastW = 0, lastH = 0;
    const ro = new ResizeObserver(() => {
      map.invalidateSize({ animate: false });
      const sz = map.getSize();
      const changed = sz.x !== lastW || sz.y !== lastH;
      lastW = sz.x;
      lastH = sz.y;
      // Only a real size change, and never under the user's fingers (one-hand zoom, measuring).
      if (changed && !zooming && !measureOnRef.current) refitTransitionRef.current();
    });
    ro.observe(el);
    return () => {
      detachZoom();
      ro.disconnect();
      map.remove();
      mapRef.current = null;
      layerRef.current = null;
      placesLayerRef.current = null;
      measureLayerRef.current = null;
      baseRef.current?.remove();
      baseRef.current = null;
    };
  }, []);

  // The base map: the desktop's vector style (OSM raster as its fallback); none offline.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (offline) {
      baseRef.current?.remove();
      baseRef.current = null;
    } else if (!baseRef.current) {
      baseRef.current = attachBaseLayer(map);
    }
  }, [offline]);

  const selKey = selected?.key ?? null;
  const pinned = showPlaces ? places.filter(hasCoords) : [];
  // Pins are rebuilt when a pinned place's position, type, number or name changes (numbers count unpinned places too).
  const placesKey = pinned.map((p) => `${p.id}:${p.lat},${p.lng}:${p.type}:${placeNumber(places, p.id)}:${p.title}`).join('|');
  // The map re-centres only when the places themselves change, not when they are merely hidden or shown.
  const fitKey = places.filter(hasCoords).map((p) => `${p.id}:${p.lat},${p.lng}`).join('|');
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
      marker.on('click', () => (measureOnRef.current ? pickRef.current({ id: n.key, lat: n.lat as number, lng: n.lng as number }) : onSelectRef.current(n.key)));
      marker.addTo(group);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dayKey, selKey]);

  // Place pins (amber rounded squares, numbered in the block's order), only for a single selected activity.
  // The markers are built once per set of places; a pick only restyles them (so no label is ever left behind).
  const placeMarkers = useRef<Map<string, L.Marker>>(new Map());
  const placeIcon = (pl: { id: string; type: BlockPlace['type'] }, hot: boolean): L.DivIcon => {
    const size = hot ? 32 : 22;
    const HIT = 44; // the tappable area; the visible square stays small
    const Icon = PLACE_ICONS[pl.type] ?? MapPin;
    const svg = renderToStaticMarkup(<Icon className={hot ? 'w-4 h-4' : 'w-3 h-3'} />);
    const num = placeNumber(places, pl.id); // a number we generate: never user text
    const html =
      `<div style="width:${HIT}px;height:${HIT}px;display:flex;align-items:center;justify-content:center"><div style="position:relative;width:${size}px;height:${size}px;border-radius:${hot ? 10 : 7}px;background:${hot ? '#d97706' : '#f59e0b'};color:#fff;display:flex;align-items:center;justify-content:center;border:2px solid #fff;box-shadow:${hot ? '0 0 0 4px rgba(245,158,11,.35),0 2px 8px rgba(0,0,0,.4)' : '0 1px 4px rgba(0,0,0,.3)'};opacity:${hot ? 1 : 0.92}">${svg}` +
      `<span style="position:absolute;right:-7px;top:-8px;min-width:15px;height:15px;padding:0 2px;border-radius:8px;background:#0f172a;color:#fff;border:1.5px solid #fff;font:700 9px system-ui;display:flex;align-items:center;justify-content:center">${num}</span></div></div>`;
    return L.divIcon({ className: 'trip-pin-icon', html, iconSize: [HIT, HIT], iconAnchor: [HIT / 2, HIT / 2] });
  };

  useEffect(() => {
    const group = placesLayerRef.current;
    if (!group) return;
    group.clearLayers();
    placeMarkers.current.clear();
    for (const pl of pinned) {
      const num = placeNumber(places, pl.id);
      const marker = L.marker([pl.lat, pl.lng], { icon: placeIcon(pl, false), title: pl.title || 'Untitled place', keyboard: true, zIndexOffset: 100 + num });
      const label = document.createElement('span');
      label.textContent = `${num}. ${pl.title || 'Untitled place'}`;
      marker.bindTooltip(label, { direction: 'top', offset: [0, -14] });
      marker.on('click', () => (measureOnRef.current ? pickRef.current({ id: `place:${pl.id}`, lat: pl.lat, lng: pl.lng }) : onPickRef.current?.(pl.id)));
      marker.addTo(group);
      placeMarkers.current.set(pl.id, marker);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placesKey]);

  useEffect(() => {
    for (const pl of pinned) {
      const m = placeMarkers.current.get(pl.id);
      if (!m) continue;
      const hot = pl.id === focusedPlaceId;
      m.setIcon(placeIcon(pl, hot));
      m.setZIndexOffset(hot ? 800 : 100 + placeNumber(places, pl.id));
      if (hot) m.openTooltip();
      else m.closeTooltip();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusedPlaceId, placesKey]);

  // The selected activity together with its place pins, so none is off-screen.
  const fitSelection = (animate: boolean): boolean => {
    const map = mapRef.current;
    if (!map || !selected || !hasPos(selected) || pinned.length === 0) return false;
    const pts = [L.latLng(selected.lat, selected.lng), ...pinned.map((p) => L.latLng(p.lat, p.lng))];
    map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 16, animate });
    return true;
  };

  // A selected transition: both ends in the visible map (never zoomed past street level).
  const fitTransition = (animate: boolean): boolean => {
    const map = mapRef.current;
    const ends = transitionEnds(selected);
    if (!map || !ends) return false;
    const size = map.getSize();
    if (size.x <= 96 || size.y <= 96) return false; // hidden or too small for the padding: no valid zoom
    map.fitBounds(L.latLngBounds([ends.from.lat, ends.from.lng], [ends.to.lat, ends.to.lng]), { padding: [48, 48], maxZoom: 16, animate });
    return true;
  };
  const trKey = (() => {
    const e = transitionEnds(selected);
    return e ? `${e.from.lat},${e.from.lng}>${e.to.lat},${e.to.lng}` : '';
  })();
  refitTransitionRef.current = () => {
    fitTransition(false);
  };

  // Centre on the selected item (or the day's route when the item has no position).
  // Deliberately not keyed on trKey: a live edit of the same transition by someone else must not move the user's view.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (fitTransition(!reduce)) return;
    if (fitSelection(!reduce)) return;
    let target: { lat: number; lng: number } | null = null;
    if (selected && hasPos(selected)) target = selected;
    else if (selected?.kind === 'transition' && selected.from && selected.to && hasPos(selected.from) && hasPos(selected.to)) {
      target = { lat: (selected.from.lat + selected.to.lat) / 2, lng: (selected.from.lng + selected.to.lng) / 2 };
    }
    if (target) map.setView([target.lat, target.lng], Math.max(map.getZoom(), 14), { animate: !reduce });
    else fitDay(!reduce);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selKey, dayKey, fitKey]);

  // A picked place: pan to it.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focusedPlaceId) return;
    const pl = pinned.find((p) => p.id === focusedPlaceId);
    if (!pl) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    map.setView([pl.lat, pl.lng], Math.max(map.getZoom(), 16), { animate: !reduce });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusedPlaceId]);

  // Straight lines only: between the two tapped pins, or from you to the selected item. Never routes or times.
  const selLat = selected && hasPos(selected) ? selected.lat : null;
  const selLng = selected && hasPos(selected) ? selected.lng : null;
  useEffect(() => {
    const g = measureLayerRef.current;
    if (!g) return;
    g.clearLayers();
    const chip = (a: { lat: number; lng: number }, b: { lat: number; lng: number }, drawLine = true) => {
      if (drawLine) {
        L.polyline([[a.lat, a.lng], [b.lat, b.lng]], { color: '#ffffff', weight: 8, opacity: 0.9, interactive: false }).addTo(g);
        L.polyline([[a.lat, a.lng], [b.lat, b.lng]], { color: '#0f172a', weight: 3.5, dashArray: '6 6', interactive: false }).addTo(g);
      }
      const text = lineDistance(a, b, loadDistanceUnit()); // generated numbers and units: never user text
      L.marker([(a.lat + b.lat) / 2, (a.lng + b.lng) / 2], {
        interactive: false,
        keyboard: false,
        icon: L.divIcon({ className: 'phone-dist-icon', html: `<div class="phone-dist-chip" data-testid="phone-dist-chip">${text}<small>straight line</small></div>`, iconSize: [0, 0] }),
        zIndexOffset: 900,
      }).addTo(g);
    };
    if (measureOn) {
      for (const sp of picks) L.circleMarker([sp.lat, sp.lng], { radius: 17, color: '#0f172a', weight: 3, fillOpacity: 0, interactive: false }).addTo(g);
      if (picks.length === 2) chip(picks[0], picks[1]);
    } else if (trKey) {
      // The transition's own line is already drawn: add its straight-line length.
      const e = transitionEnds(selected)!;
      chip(e.from, e.to, false);
    } else if (youPos && selLat !== null && selLng !== null) {
      L.circleMarker([youPos.lat, youPos.lng], { radius: 8, color: '#ffffff', weight: 3, fillColor: '#2563eb', fillOpacity: 1, interactive: false }).addTo(g);
      chip(youPos, { lat: selLat, lng: selLng });
    }
  }, [measureOn, picks, youPos?.lat, youPos?.lng, selLat, selLng, trKey]);

  // Picked pins that are no longer on this map (another day or stop) are forgotten.
  useEffect(() => setPicks([]), [dayKey, placesKey]);

  const toggleMeasure = () => {
    setMeasureOn((on) => !on);
    setPicks([]);
  };
  const measureTop = places.length > 0 && onTogglePlaces ? 52 : 8;

  return (
    <div className="absolute inset-0 bg-slate-200" data-testid="phone-map">
      <div ref={containerRef} className="absolute inset-0" data-testid="phone-map-canvas" />
      {offline && (
        <span
          data-testid="phone-map-offline-note"
          style={{ top: measureTop + 44 }}
          className={`absolute left-2 z-[500] inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-white/95 px-2 py-1 text-[11px] text-amber-700`}
        >
          <WifiOff className="w-3 h-3" />
          Map tiles unavailable offline · pins &amp; route only
        </span>
      )}
      <button
        type="button"
        data-testid="phone-measure-toggle"
        aria-pressed={measureOn}
        aria-label={measureOn ? 'Stop measuring' : 'Measure a straight-line distance between two pins'}
        onClick={toggleMeasure}
        style={{ top: measureTop }}
        className={`absolute left-2 z-[500] inline-flex h-10 items-center gap-1.5 rounded-xl border pl-2 pr-3 text-[12.5px] font-semibold cursor-pointer ${measureOn ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white/95 text-slate-700'}`}
      >
        <Ruler className="w-4 h-4" />
        {measureOn ? (picks.length === 2 ? 'Done' : `Measuring · ${picks.length}/2`) : 'Measure'}
      </button>
      {measureOn && picks.length < 2 && (
        <span data-testid="phone-measure-hint" className="absolute bottom-14 left-2 z-[500] rounded-lg bg-slate-900/90 px-2.5 py-1.5 text-[12px] text-white">
          {picks.length === 0 ? 'Tap a pin to start' : 'Tap a second pin'}
        </span>
      )}
      {places.length > 0 && onTogglePlaces && (
        <button
          type="button"
          data-testid="phone-places-toggle"
          aria-pressed={showPlaces}
          aria-label={`${showPlaces ? 'Hide' : 'Show'} places on the map`}
          onClick={onTogglePlaces}
          className={`absolute left-2 top-2 z-[500] inline-flex h-10 items-center gap-1.5 rounded-xl border border-slate-300 bg-white/95 pl-2 pr-3 text-[12.5px] font-semibold cursor-pointer ${showPlaces ? 'text-slate-700' : 'text-slate-500'}`}
        >
          <span aria-hidden className={`grid h-5 w-5 place-items-center rounded-md text-white ${showPlaces ? 'bg-amber-500' : 'bg-slate-300'}`}>
            <MapPin className="w-3 h-3" />
          </span>
          Places <b className={showPlaces ? 'text-amber-700' : 'text-slate-500'}>{places.length}</b>
        </button>
      )}
      <button
        type="button"
        aria-label={pinned.length > 0 ? 'Fit this stop and its places' : 'Fit the whole day'}
        onClick={() => { if (!fitSelection(true)) fitDay(true); }}
        className="absolute right-2 top-2 z-[500] w-10 h-10 grid place-items-center rounded-xl border border-slate-300 bg-white/95 text-slate-700 cursor-pointer"
      >
        <Maximize2 className="w-4 h-4" />
      </button>
      {!offline && (
        <span className="absolute left-1.5 bottom-1 z-[500] rounded bg-white/70 px-1 text-[9px] text-slate-500">© OpenStreetMap · OpenFreeMap</span>
      )}
    </div>
  );
};
