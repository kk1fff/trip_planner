import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import {
  ArrowLeftRight,
  ExternalLink,
  Maximize2,
  Minus,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import type { DayHotel, Project, TravelMode, TripBlock } from '../../shared/types';
import {
  buildGoogleMapsDirectionsUrl,
  buildGoogleMapsPlaceUrl,
  utcMsToZonedParts,
} from '../../shared/timezone';
import { fetchOsrmRouteApi, type OsrmRouteResult } from '../api';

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

function safeTooltipEl(text: string): HTMLElement {
  const el = document.createElement('span');
  el.textContent = text;
  return el;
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
  const onUpdateRef = useRef(onUpdateSelectedNodes);
  onUpdateRef.current = onUpdateSelectedNodes;

  const [zoomLevel, setZoomLevel] = useState<number>(12);
  const [osrmRoute, setOsrmRoute] = useState<OsrmRouteResult | null>(null);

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

  // Initialize Leaflet map once
  useEffect(() => {
    const container = mapContainerRef.current;
    if (!container || mapRef.current) return;

    const map = L.map(container, {
      center: [35.6812, 139.7671],
      zoom: 12,
      zoomControl: false,
      scrollWheelZoom: true,
      wheelDebounceTime: 40,
      wheelPxPerZoomLevel: 60,
    });

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);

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
      map.remove();
      mapRef.current = null;
      layerGroupRef.current = null;
    };
  }, []);

  // Fetch OSRM route preview whenever actual coordinate sequence or travelMode changes
  useEffect(() => {
    let cancelled = false;
    setOsrmRoute(null);
    if (selectedWithCoords.length < 2) return;

    const pts = selectedWithCoords.map((n) => ({ lat: n.lat!, lng: n.lng! }));
    fetchOsrmRouteApi(pts, travelMode).then((res) => {
      if (!cancelled) setOsrmRoute(res);
    });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCoordsKey, travelMode]);

  // Render markers and ordered polyline on Leaflet (safe DOM tooltips, no callback churn)
  useEffect(() => {
    const map = mapRef.current;
    const group = layerGroupRef.current;
    if (!map || !group) return;

    group.clearLayers();
    const selectedSet = new Set(selectedNodes);

    // 1. Ordered route polyline
    if (selectedWithCoords.length >= 2) {
      const latLngs: L.LatLngExpression[] =
        osrmRoute && osrmRoute.geometry.length >= 2
          ? osrmRoute.geometry
          : selectedWithCoords.map((n) => [n.lat!, n.lng!]);

      L.polyline(latLngs, {
        color: '#059669',
        weight: 4,
        opacity: 0.85,
        dashArray: osrmRoute ? undefined : '8 6',
      }).addTo(group);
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
  }, [allNodes, orderedSelected, selectedWithCoords, selectedNodes, osrmRoute]);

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

  const formatDist = (meters: number) =>
    meters >= 1000 ? `${(meters / 1000).toFixed(1)} km` : `${Math.round(meters)} m`;
  const formatDur = (secs: number) => {
    const mins = Math.round(secs / 60);
    if (mins < 60) return `${mins} min`;
    return `${Math.floor(mins / 60)}h ${mins % 60}m`;
  };

  return (
    <div
      className="h-full min-h-[420px] md:min-h-0 bg-white flex flex-col overflow-hidden"
      data-testid="map-panel"
    >
      {/* Compact Map Header (No subtitle) */}
      <div className="shrink-0 px-3 py-1.5 border-b border-slate-200 flex items-center justify-between gap-2 bg-white">
        <h3 className="text-sm font-semibold text-slate-900 truncate">Ordered Visit Map</h3>
        <div className="flex items-center gap-1.5 shrink-0">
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
          <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-medium tabular-nums">
            {orderedSelected.length} selected
          </span>
        </div>
      </div>

      {/* Full-Height Expanded Leaflet Map Area (Scroll to zoom enabled) */}
      <div className="relative flex-1 min-h-0 w-full overflow-hidden bg-slate-100">
        <div
          ref={mapContainerRef}
          className="w-full h-full"
          data-testid="leaflet-map"
        />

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

      {/* Sticky Bottom Route Info & Options Dock */}
      <div
        data-testid="map-route-dock"
        className="shrink-0 mt-auto border-t border-slate-200 bg-white px-3 py-2.5 space-y-2 shadow-[0_-2px_10px_rgba(15,23,42,0.04)]"
      >
        {/* Route Meta + Reverse / Clear */}
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-xs font-semibold text-slate-900 shrink-0">Route</span>
            {osrmRoute && (
              <span className="px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[11px] font-medium shadow-xs tabular-nums truncate">
                {formatDist(osrmRoute.distanceMeters)} · ~{formatDur(osrmRoute.durationSeconds)}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => onUpdateSelectedNodes([...selectedNodes].reverse())}
              disabled={selectedNodes.length < 2}
              title="Reverse visit order"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs bg-slate-50 border border-slate-200 text-slate-700 hover:border-blue-400 disabled:opacity-40 cursor-pointer"
            >
              <ArrowLeftRight className="w-3 h-3" />
              Reverse
            </button>
            <button
              type="button"
              onClick={() => onUpdateSelectedNodes([])}
              disabled={selectedNodes.length === 0}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs bg-slate-50 border border-slate-200 text-slate-600 hover:text-rose-600 disabled:opacity-40 cursor-pointer"
            >
              <Trash2 className="w-3 h-3" />
              Clear
            </button>
          </div>
        </div>

        {/* Ordered Visit Sequence Chips */}
        <div className="rounded-md border border-slate-200 bg-slate-50 p-1.5 text-xs max-h-20 overflow-y-auto">
          {orderedSelected.length === 0 ? (
            <div className="text-slate-500">
              Shift/Cmd+Click blocks or hotels (or enable <strong>Multi-Select Order</strong>) to
              preview a numbered visiting route on the map.
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1">
              {orderedSelected.map((node, idx) => (
                <React.Fragment key={node.key}>
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-white border border-slate-200 text-slate-800">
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

        {/* Travel Mode + Open in Google Maps New Tab */}
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex items-center gap-1">
            {TRAVEL_MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => onChangeTravelMode(m.id)}
                className={`px-2 py-1 rounded text-xs font-medium border cursor-pointer ${
                  travelMode === m.id
                    ? 'bg-blue-600 text-white border-blue-600'
                    : 'bg-slate-50 text-slate-600 border-slate-200 hover:text-slate-900'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          {googleMapsUrl ? (
            <a
              href={googleMapsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-blue-600 text-white hover:bg-blue-700 no-underline shadow-xs"
            >
              <span>
                {orderedSelected.length === 1
                  ? 'Open in Google Maps'
                  : `Open ${orderedSelected.length}-Stop Route`}
              </span>
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          ) : (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-slate-100 text-slate-400">
              Select stops for Google Maps
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
