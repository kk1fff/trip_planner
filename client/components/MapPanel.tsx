import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import { setWorkerUrl } from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { maplibreGL } from '@maplibre/maplibre-gl-leaflet';
import {
  ArrowLeftRight,
  Bike,
  Car,
  Check,
  ChevronDown,
  ExternalLink,
  Footprints,
  Maximize2,
  Minus,
  Plus,
  RotateCcw,
  TrainFront,
  Trash2,
  X,
} from 'lucide-react';
import type { DayHotel, Project, TravelMode, TripBlock } from '../../shared/types';
import {
  buildGoogleMapsDirectionsUrl,
  buildGoogleMapsPlaceUrl,
  utcMsToZonedParts,
} from '../../shared/timezone';

setWorkerUrl(maplibreWorkerUrl);

const OPENFREEMAP_LIBERTY_STYLE = 'https://tiles.openfreemap.org/styles/liberty';

function supportsWebGL2(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

export interface MapNode {
  key: string;
  type: 'block' | 'startHotel' | 'endHotel';
  title: string;
  location: string;
  lat: number | null;
  lng: number | null;
}

interface MapPanelProps {
  project: Project;
  blocks: TripBlock[];
  hotels: DayHotel[];
  selectedNodes: string[];
  travelMode: TravelMode;
  mapWidthPct?: number;
  onResizeMapWidthPct?: (mapPct: number) => void;
  onChangeTravelMode: (mode: TravelMode) => void;
  onUpdateSelectedNodes: (nextNodes: string[]) => void;
}

const TRAVEL_MODES: Array<{ id: TravelMode; label: string }> = [
  { id: 'transit', label: 'Transit' },
  { id: 'walking', label: 'Walk' },
  { id: 'driving', label: 'Drive' },
  { id: 'bicycling', label: 'Bike' },
];

function TravelModeIcon({ mode, className = 'w-3.5 h-3.5' }: { mode: TravelMode; className?: string }) {
  switch (mode) {
    case 'walking':
      return <Footprints className={className} />;
    case 'driving':
      return <Car className={className} />;
    case 'bicycling':
      return <Bike className={className} />;
    default:
      return <TrainFront className={className} />;
  }
}

function safeTooltipEl(text: string): HTMLElement {
  const el = document.createElement('span');
  el.textContent = text;
  return el;
}

function buildCurvedArrowSegment(
  map: L.Map,
  from: [number, number],
  to: [number, number]
): {
  latLngs: Array<[number, number]>;
  arrowPos: [number, number];
  angleDeg: number;
} | null {
  const refZoom = 14;
  const pA = map.project(from, refZoom);
  const pB = map.project(to, refZoom);
  const dx = pB.x - pA.x;
  const dy = pB.y - pA.y;
  const dist = Math.hypot(dx, dy);
  if (!Number.isFinite(dist) || dist < 1.5) return null;

  // Quadratic Bézier control point offset perpendicular to segment direction.
  // Because normal flips sign for B -> A, round trips form a clean two-way arc.
  const bend = dist * 0.2;
  const cx = (pA.x + pB.x) / 2 - (dy / dist) * bend;
  const cy = (pA.y + pB.y) / 2 + (dx / dist) * bend;

  const steps = 24;
  const latLngs: Array<[number, number]> = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const inv = 1 - t;
    const x = inv * inv * pA.x + 2 * inv * t * cx + t * t * pB.x;
    const y = inv * inv * pA.y + 2 * inv * t * cy + t * t * pB.y;
    const ll = map.unproject(L.point(x, y), refZoom);
    latLngs.push([ll.lat, ll.lng]);
  }

  // Place directional arrowhead slightly past midpoint so it stays clear of pin badges at all zooms
  const tArrow = 0.56;
  const invA = 1 - tArrow;
  const ax = invA * invA * pA.x + 2 * invA * tArrow * cx + tArrow * tArrow * pB.x;
  const ay = invA * invA * pA.y + 2 * invA * tArrow * cy + tArrow * tArrow * pB.y;
  const arrowLl = map.unproject(L.point(ax, ay), refZoom);

  const tx = 2 * invA * (cx - pA.x) + 2 * tArrow * (pB.x - cx);
  const ty = 2 * invA * (cy - pA.y) + 2 * tArrow * (pB.y - cy);
  const angleDeg = Math.atan2(ty, tx) * (180 / Math.PI);

  return {
    latLngs,
    arrowPos: [arrowLl.lat, arrowLl.lng],
    angleDeg,
  };
}

export const MapPanel: React.FC<MapPanelProps> = ({
  project,
  blocks,
  hotels,
  selectedNodes,
  travelMode,
  mapWidthPct,
  onResizeMapWidthPct,
  onChangeTravelMode,
  onUpdateSelectedNodes,
}) => {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerGroupRef = useRef<L.LayerGroup | null>(null);
  const modeMenuRef = useRef<HTMLDivElement | null>(null);
  const modeBtnRef = useRef<HTMLButtonElement | null>(null);
  const onUpdateRef = useRef(onUpdateSelectedNodes);
  onUpdateRef.current = onUpdateSelectedNodes;

  const [zoomLevel, setZoomLevel] = useState<number>(12);
  const [showModeMenu, setShowModeMenu] = useState(false);

  // Close travel-mode dropdown on outside pointerdown (capture phase) or Escape
  useEffect(() => {
    if (!showModeMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (modeMenuRef.current && !modeMenuRef.current.contains(e.target as Node)) {
        setShowModeMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowModeMenu(false);
        modeBtnRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showModeMenu]);

  const { nodeByKey, allNodes } = useMemo(() => {
    const map = new Map<string, MapNode>();
    const list: MapNode[] = [];

    for (const h of hotels) {
      const key = `hotel:${h.id}`;
      const node: MapNode = {
        key,
        type: h.slot === 'start' ? 'startHotel' : 'endHotel',
        title: `${h.name} (${h.slot === 'start' ? 'Start' : 'End'})`,
        location: h.address || h.location || h.name,
        lat: h.lat,
        lng: h.lng,
      };
      map.set(key, node);
      list.push(node);
    }

    for (const b of blocks) {
      if (b.kind !== 'activity') continue;
      const key = `blk:${b.id}`;
      const node: MapNode = {
        key,
        type: 'block',
        title: b.topic,
        location: b.address || b.location || b.topic,
        lat: b.lat,
        lng: b.lng,
      };
      map.set(key, node);
      list.push(node);
    }

    return { nodeByKey: map, allNodes: list };
  }, [blocks, hotels]);

  const orderedSelected = useMemo(
    () => selectedNodes.map((k) => nodeByKey.get(k)).filter((n): n is MapNode => Boolean(n)),
    [selectedNodes, nodeByKey]
  );

  const selectedWithCoords = useMemo(
    () => orderedSelected.filter((n) => n.lat !== null && n.lng !== null),
    [orderedSelected]
  );

  const selectedCoordsKey = useMemo(
    () => selectedWithCoords.map((n) => `${n.lat!.toFixed(5)},${n.lng!.toFixed(5)}`).join(';'),
    [selectedWithCoords]
  );

  // Initialize Leaflet map once with free OpenFreeMap Liberty vector tiles via MapLibre GL
  useEffect(() => {
    const container = mapContainerRef.current;
    if (!container || mapRef.current) return;

    const map = L.map(container, {
      center: [35.6812, 139.7671],
      zoom: 12,
      minZoom: 1,
      maxZoom: 19,
      maxBounds: [
        [-85, -Infinity],
        [85, Infinity],
      ],
      maxBoundsViscosity: 1,
      zoomControl: false,
      scrollWheelZoom: true,
      wheelDebounceTime: 40,
      wheelPxPerZoomLevel: 60,
    });

    const addOsmFallback = () => {
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap contributors',
      }).addTo(map);
    };

    let glLayer: L.MaplibreGL | null = null;
    if (supportsWebGL2()) {
      const candidate = maplibreGL({
        style: OPENFREEMAP_LIBERTY_STYLE,
      });
      try {
        candidate.addTo(map);
        glLayer = candidate;
        const glMap = candidate.getMaplibreMap();
        let styleLoaded = false;
        let fellBack = false;
        glMap?.once('load', () => {
          styleLoaded = true;
        });
        glMap?.on('error', () => {
          if (styleLoaded || fellBack || mapRef.current !== map) return;
          fellBack = true;
          try {
            map.removeLayer(candidate);
          } catch {
            // ignore cleanup error
          }
          glLayer = null;
          addOsmFallback();
        });
      } catch {
        // Ensure any partially-attached layer is cleaned up before adding raster fallback
        try {
          if (map.hasLayer(candidate)) {
            map.removeLayer(candidate);
          }
        } catch {
          // ignore cleanup error
        }
        addOsmFallback();
      }
    } else {
      addOsmFallback();
    }

    const group = L.layerGroup().addTo(map);
    map.on('zoomend', () => setZoomLevel(map.getZoom()));

    mapRef.current = map;
    layerGroupRef.current = group;

    const ro = new ResizeObserver(() => {
      map.invalidateSize({ animate: false });
    });
    ro.observe(container);

    return () => {
      ro.disconnect();
      void glLayer;
      try {
        map.remove();
      } finally {
        mapRef.current = null;
        layerGroupRef.current = null;
      }
    };
  }, []);

  // Render curved directional stop connectors and markers on Leaflet (no road routing)
  useEffect(() => {
    const map = mapRef.current;
    const group = layerGroupRef.current;
    if (!map || !group) return;

    group.clearLayers();
    const selectedSet = new Set(selectedNodes);

    // 1. Curved dashed directional arrows between consecutive selected stops
    if (selectedWithCoords.length >= 2) {
      for (let i = 0; i < selectedWithCoords.length - 1; i++) {
        const a = selectedWithCoords[i];
        const b = selectedWithCoords[i + 1];
        const curve = buildCurvedArrowSegment(map, [a.lat!, a.lng!], [b.lat!, b.lng!]);
        if (!curve) continue;

        L.polyline(curve.latLngs, {
          color: '#ffffff',
          weight: 5,
          opacity: 0.72,
          interactive: false,
        }).addTo(group);

        L.polyline(curve.latLngs, {
          color: '#059669',
          weight: 2.6,
          opacity: 0.92,
          dashArray: '6 5',
          interactive: false,
        }).addTo(group);

        const arrowIcon = L.divIcon({
          className: 'trip-pin-icon',
          html: `<div style="width:16px;height:16px;display:flex;align-items:center;justify-content:center;transform:rotate(${curve.angleDeg.toFixed(1)}deg);"><svg width="14" height="14" viewBox="0 0 14 14"><path d="M 2 2 L 12 7 L 2 12 L 4.8 7 Z" fill="#059669" stroke="#ffffff" stroke-width="1.4" stroke-linejoin="round"/></svg></div>`,
          iconSize: [16, 16],
          iconAnchor: [8, 8],
        });

        L.marker(curve.arrowPos, {
          icon: arrowIcon,
          interactive: false,
          keyboard: false,
          zIndexOffset: 250,
        }).addTo(group);
      }
    }

    // 2. Unselected context pins
    allNodes.forEach((n) => {
      if (selectedSet.has(n.key) || n.lat === null || n.lng === null) return;
      const isHotel = n.type !== 'block';
      const icon = L.divIcon({
        className: 'trip-pin-icon',
        html: `<div style="width:16px;height:16px;border-radius:9999px;background:${isHotel ? '#e11d48' : '#64748b'};opacity:0.75;border:2px solid #ffffff;box-shadow:0 1px 4px rgba(0,0,0,0.28);"></div>`,
        iconSize: [16, 16],
        iconAnchor: [8, 8],
      });
      const marker = L.marker([n.lat, n.lng], { icon }).addTo(group);
      marker.bindTooltip(safeTooltipEl(`${n.title} (click to add to order)`), {
        direction: 'top',
      });
      marker.on('click', () => {
        onUpdateRef.current([...selectedNodes, n.key]);
      });
    });

    // 3. Ordered selected pins (co-located stops combined into e.g. "1·4")
    const coordGroups = new Map<string, Array<{ node: MapNode; order: number }>>();
    orderedSelected.forEach((n, idx) => {
      if (n.lat === null || n.lng === null) return;
      const bucketKey = `${n.lat.toFixed(4)},${n.lng.toFixed(4)}`;
      const arr = coordGroups.get(bucketKey) ?? [];
      arr.push({ node: n, order: idx + 1 });
      coordGroups.set(bucketKey, arr);
    });

    coordGroups.forEach((entries) => {
      const first = entries[0].node;
      const isHotel = entries.some((e) => e.node.type !== 'block');
      const bg = isHotel ? '#e11d48' : '#059669';
      const label = entries.map((e) => e.order).join('·');
      const width = entries.length > 1 ? Math.max(32, 16 + label.length * 7) : 26;
      const icon = L.divIcon({
        className: 'trip-pin-icon',
        html: `<div style="min-width:${width}px;height:26px;padding:0 6px;border-radius:9999px;background:${bg};color:#ffffff;font-weight:700;font-size:12px;display:flex;align-items:center;justify-content:center;border:2.5px solid #ffffff;box-shadow:0 2px 8px rgba(0,0,0,0.35);white-space:nowrap;">${label}</div>`,
        iconSize: [width, 26],
        iconAnchor: [width / 2, 13],
      });
      const marker = L.marker([first.lat!, first.lng!], {
        icon,
        zIndexOffset: 500 + entries[entries.length - 1].order,
      }).addTo(group);
      const tooltipText = entries.map((e) => `#${e.order}: ${e.node.title}`).join(' / ');
      marker.bindTooltip(safeTooltipEl(tooltipText), { direction: 'top' });
      marker.on('click', () => {
        const removeKeys = new Set(entries.map((e) => e.node.key));
        onUpdateRef.current(selectedNodes.filter((k) => !removeKeys.has(k)));
      });
    });
  }, [allNodes, orderedSelected, selectedWithCoords, selectedNodes]);

  const fitBounds = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    const pts =
      selectedWithCoords.length > 0
        ? selectedWithCoords
        : allNodes.filter((n) => n.lat !== null && n.lng !== null);
    if (pts.length === 0) return;
    if (pts.length === 1) {
      map.setView([pts[0].lat!, pts[0].lng!], 14, { animate: true });
      return;
    }
    const bounds = L.latLngBounds(pts.map((p) => [p.lat!, p.lng!] as [number, number]));
    map.fitBounds(bounds, {
      paddingTopLeft: [48, 56],
      paddingBottomRight: [54, 40],
      maxZoom: 15,
    });
  }, [selectedWithCoords, allNodes]);

  useEffect(() => {
    if (selectedCoordsKey) {
      fitBounds();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCoordsKey, project.id]);

  const googleMapsUrl = useMemo(() => {
    const locs = orderedSelected.map((n) => n.location).filter(Boolean);
    if (locs.length === 0) return null;
    if (locs.length === 1) return buildGoogleMapsPlaceUrl(locs[0]);
    return buildGoogleMapsDirectionsUrl({
      origin: locs[0],
      destination: locs[locs.length - 1],
      waypoints: locs.slice(1, -1),
      mode: travelMode,
    });
  }, [orderedSelected, travelMode]);

  const handleSelectDayPath = (dateStr: string) => {
    const seq: string[] = [];
    hotels
      .filter((h) => h.slot === 'start' && h.localDate === dateStr)
      .forEach((h) => seq.push(`hotel:${h.id}`));
    blocks
      .filter(
        (b) =>
          b.kind === 'activity' &&
          utcMsToZonedParts(b.startUtc, project.homeTimezone).dateStr === dateStr
      )
      .sort((a, b) => a.startUtc - b.startUtc)
      .forEach((b) => seq.push(`blk:${b.id}`));
    hotels
      .filter((h) => h.slot === 'end' && h.localDate === dateStr)
      .forEach((h) => seq.push(`hotel:${h.id}`));
    onUpdateSelectedNodes(seq);
  };

  const activeModeLabel = TRAVEL_MODES.find((m) => m.id === travelMode)?.label ?? 'Transit';

  return (
    <div
      className="h-full min-h-[420px] md:min-h-0 bg-white flex flex-col overflow-hidden"
      data-testid="map-panel"
    >
      {/* Compact Map Header: Title + Selected Count + S/M/L + Folded Mode & Google Maps Split Button */}
      <div className="shrink-0 px-3 py-1.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 bg-white relative z-30">
        <div className="flex items-center gap-1.5 min-w-0">
          <h3 className="text-sm font-semibold text-slate-900 truncate">Ordered Visit Map</h3>
          <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-medium tabular-nums shrink-0">
            {orderedSelected.length} selected
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 max-w-full">
          {onResizeMapWidthPct && (
            <div
              className="hidden md:inline-flex items-center rounded-md border border-slate-200 bg-slate-50 p-0.5 text-[11px]"
              role="group"
              aria-label="Map horizontal width presets"
            >
              {[
                { label: 'S', pct: 30, title: 'Compact map width (30%)' },
                { label: 'M', pct: 45, title: 'Medium map width (45%)' },
                { label: 'L', pct: 65, title: 'Wide map width (65%)' },
              ].map((preset) => {
                const active = mapWidthPct !== undefined && Math.abs(mapWidthPct - preset.pct) <= 4;
                return (
                  <button
                    key={preset.label}
                    type="button"
                    title={preset.title}
                    data-testid={`map-width-${preset.label.toLowerCase()}`}
                    onClick={() => onResizeMapWidthPct(preset.pct)}
                    className={`px-1.5 py-0.5 rounded font-semibold cursor-pointer ${
                      active
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          )}

          {/* Folded Travel Mode Icon + Down Arrow + Google Maps Split Button */}
          <div
            ref={modeMenuRef}
            data-testid="gmaps-split-btn"
            className="relative inline-flex items-stretch rounded-md shadow-xs"
          >
            <button
              ref={modeBtnRef}
              type="button"
              data-testid="travel-mode-menu-btn"
              aria-label={`Travel mode: ${activeModeLabel}`}
              aria-haspopup="menu"
              aria-expanded={showModeMenu}
              title={`Travel mode: ${activeModeLabel} (click to switch)`}
              onClick={() => setShowModeMenu((v) => !v)}
              className={`inline-flex items-center gap-0.5 px-2 py-1 rounded-l-md border-r cursor-pointer ${
                googleMapsUrl
                  ? 'bg-blue-700 hover:bg-blue-800 text-white border-blue-500/70'
                  : 'bg-slate-200 hover:bg-slate-300 text-slate-700 border-slate-300'
              }`}
            >
              <TravelModeIcon mode={travelMode} className="w-3.5 h-3.5" />
              <ChevronDown
                className={`w-3 h-3 transition-transform ${
                  showModeMenu ? 'rotate-180' : ''
                } ${googleMapsUrl ? 'text-blue-100' : 'text-slate-500'}`}
              />
            </button>

            {googleMapsUrl ? (
              <a
                href={googleMapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setShowModeMenu(false)}
                title={
                  orderedSelected.length === 1
                    ? 'Open stop in Google Maps'
                    : `Open ${orderedSelected.length}-stop ${activeModeLabel} route in Google Maps`
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-r-md text-xs font-medium bg-blue-600 text-white hover:bg-blue-700 no-underline whitespace-nowrap"
              >
                <span>
                  {orderedSelected.length === 1
                    ? 'Google Maps'
                    : `${orderedSelected.length}-Stop Map`}
                </span>
                <ExternalLink className="w-3 h-3 shrink-0" />
              </a>
            ) : (
              <button
                type="button"
                disabled
                title="Select stops to open in Google Maps"
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-r-md text-xs font-medium bg-slate-100 text-slate-400 whitespace-nowrap select-none cursor-not-allowed"
              >
                <span>Google Maps</span>
                <ExternalLink className="w-3 h-3 shrink-0 opacity-60" />
              </button>
            )}

            {showModeMenu && (
              <div
                data-testid="travel-mode-popover"
                role="menu"
                aria-label="Travel mode"
                className="absolute right-0 top-full mt-1.5 w-36 bg-white border border-slate-200 rounded-lg shadow-xl p-1 space-y-0.5 z-50 text-xs"
              >
                <div className="px-2 py-1 text-[11px] font-semibold text-slate-400">
                  Travel Mode
                </div>
                {TRAVEL_MODES.map((m) => {
                  const active = travelMode === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      onClick={() => {
                        onChangeTravelMode(m.id);
                        setShowModeMenu(false);
                      }}
                      className={`w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-md cursor-pointer ${
                        active
                          ? 'bg-blue-50 text-blue-700 font-semibold'
                          : 'text-slate-700 hover:bg-slate-100'
                      }`}
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <TravelModeIcon mode={m.id} className="w-3.5 h-3.5" />
                        <span>{m.label}</span>
                      </span>
                      {active && <Check className="w-3.5 h-3.5 text-blue-600" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Full-Height Expanded Leaflet Map Area (Scroll to zoom enabled) */}
      <div className="relative flex-1 min-h-0 w-full overflow-hidden bg-slate-100">
        <div ref={mapContainerRef} className="w-full h-full" data-testid="leaflet-map" />

        {/* Floating Top-Left Quick Day Path Pills */}
        {project.dates.length > 0 && (
          <div
            onWheel={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            className="absolute top-2.5 left-2.5 z-20 flex items-center gap-1 bg-white/95 backdrop-blur-xs border border-slate-200 rounded-lg p-1 shadow-sm max-w-[calc(100%-58px)] overflow-x-auto"
          >
            {project.dates.map((d, idx) => (
              <button
                key={d}
                type="button"
                onClick={() => handleSelectDayPath(d)}
                className="px-2 py-0.5 rounded text-xs bg-slate-50 border border-slate-200 text-slate-700 hover:border-emerald-500 hover:text-emerald-700 hover:bg-emerald-50/60 cursor-pointer shrink-0 font-medium"
              >
                Day {idx + 1}
              </button>
            ))}
          </div>
        )}

        {/* Floating Top-Right Zoom Controls */}
        <div
          onWheel={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className="absolute top-2.5 right-2.5 z-20 flex flex-col gap-1 bg-white/95 backdrop-blur-xs border border-slate-200 rounded-lg p-1 shadow-sm"
        >
          <button
            type="button"
            onClick={() => mapRef.current?.zoomIn()}
            title="Zoom in"
            aria-label="Zoom in"
            className="w-7 h-7 rounded bg-slate-50 border border-slate-200 hover:border-blue-500 text-slate-800 flex items-center justify-center cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => mapRef.current?.zoomOut()}
            title="Zoom out"
            aria-label="Zoom out"
            className="w-7 h-7 rounded bg-slate-50 border border-slate-200 hover:border-blue-500 text-slate-800 flex items-center justify-center cursor-pointer"
          >
            <Minus className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={fitBounds}
            title="Fit selected stops"
            aria-label="Fit selected stops"
            className="w-7 h-7 rounded bg-slate-50 border border-slate-200 hover:border-blue-500 text-slate-800 flex items-center justify-center cursor-pointer"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => mapRef.current?.setView([35.6812, 139.7671], 11)}
            title="Reset view"
            aria-label="Reset view"
            className="w-7 h-7 rounded bg-slate-50 border border-slate-200 hover:border-blue-500 text-slate-800 flex items-center justify-center cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
          </button>
        </div>

        {/* Floating Bottom-Left Zoom Level Badge */}
        <div className="absolute bottom-2.5 left-2.5 z-20 flex items-center gap-1.5 pointer-events-none">
          <span className="px-2 py-0.5 rounded bg-white/95 border border-slate-200 text-[11px] font-mono text-slate-700 shadow-xs">
            Zoom {zoomLevel}
          </span>
        </div>
      </div>

      {/* Slim Sticky Bottom Ordered Stops Dock */}
      <div
        data-testid="map-route-dock"
        className="@container shrink-0 mt-auto border-t border-slate-200 bg-white px-3 py-2 flex items-center justify-between gap-2 shadow-[0_-2px_10px_rgba(15,23,42,0.04)]"
      >
        {/* Ordered Visit Sequence Chips */}
        <div className="flex-1 min-w-0 max-h-20 overflow-y-auto text-xs">
          {orderedSelected.length === 0 ? (
            <div className="text-slate-500 truncate">
              Shift/Cmd+Click stops or click map pins to set visit order.
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1">
              {orderedSelected.map((node, idx) => (
                <React.Fragment key={node.key}>
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-slate-50 border border-slate-200 text-slate-800">
                    <span
                      className={`w-4 h-4 rounded-full text-[11px] font-bold text-white inline-flex items-center justify-center ${
                        node.type === 'block' ? 'bg-emerald-600' : 'bg-rose-600'
                      }`}
                    >
                      {idx + 1}
                    </span>
                    <span className="max-w-[120px] truncate">{node.title}</span>
                    {node.lat === null && (
                      <span
                        title="No coordinates yet — click Locate in editor"
                        className="text-amber-600"
                      >
                        •
                      </span>
                    )}
                    <button
                      type="button"
                      aria-label={`Remove ${node.title}`}
                      onClick={() =>
                        onUpdateSelectedNodes(selectedNodes.filter((k) => k !== node.key))
                      }
                      className="text-slate-400 hover:text-rose-600 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                  {idx < orderedSelected.length - 1 && (
                    <span className="text-slate-400">→</span>
                  )}
                </React.Fragment>
              ))}
            </div>
          )}
        </div>

        {/* Compact Reverse & Clear Controls */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => onUpdateSelectedNodes([...selectedNodes].reverse())}
            disabled={selectedNodes.length < 2}
            title="Reverse visit order"
            aria-label="Reverse visit order"
            className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-slate-50 border border-slate-200 text-slate-700 hover:border-blue-400 disabled:opacity-40 cursor-pointer"
          >
            <ArrowLeftRight className="w-3 h-3" />
            <span className="hidden @[420px]:inline">Reverse</span>
          </button>
          <button
            type="button"
            onClick={() => onUpdateSelectedNodes([])}
            disabled={selectedNodes.length === 0}
            title="Clear selected stops"
            aria-label="Clear selected stops"
            className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-slate-50 border border-slate-200 text-slate-600 hover:text-rose-600 disabled:opacity-40 cursor-pointer"
          >
            <Trash2 className="w-3 h-3" />
            <span className="hidden @[420px]:inline">Clear</span>
          </button>
        </div>
      </div>
    </div>
  );
};
