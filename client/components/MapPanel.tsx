import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import { renderToStaticMarkup } from 'react-dom/server';
import { useHoveredPlace } from '../placesStore';
import { PLACE_ICONS } from './BlockPlaces';
import type { MapCandidate } from '../candidate';
import { setWorkerUrl } from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { maplibreGL } from '@maplibre/maplibre-gl-leaflet';
import {
  ArrowLeftRight,
  Bike,
  Car,
  Check,
  ChevronDown,
  Eraser,
  ExternalLink,
  Footprints,
  Maximize2,
  Minus,
  Pencil,
  Plus,
  RotateCcw,
  TrainFront,
  Trash2,
  X,
} from 'lucide-react';
import type {
  DayHotel,
  MapDrawingStroke,
  Project,
  TravelMode,
  TripBlock,
} from '../../shared/types';
import {
  buildGoogleMapsDirectionsUrl,
  buildGoogleMapsPlaceUrl,
  mapsPlaceQuery,
  hotelPlace,
  utcMsToZonedParts,
} from '../../shared/timezone';
import {
  formatDistance,
  haversineMeters,
  loadDistanceUnit,
  saveDistanceUnit,
  type DistanceUnit,
} from '../distance';
import { fetchMapSnapshotMetaApi, uploadMapSnapshotApi } from '../api';

setWorkerUrl(maplibreWorkerUrl);

const OPENFREEMAP_LIBERTY_STYLE = 'https://tiles.openfreemap.org/styles/liberty';

const DRAW_COLORS: Array<{ hex: string; label: string }> = [
  { hex: '#ef4444', label: 'Red' },
  { hex: '#2563eb', label: 'Blue' },
  { hex: '#d97706', label: 'Amber' },
];

const MAX_CLIENT_STROKES = 100;
const MAX_CLIENT_POINTS_PER_STROKE = 2000;

type DrawMode = 'idle' | 'draw' | 'erase';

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

/**
 * Leaflet ignores/overwrites a view change requested while an animated zoom is still running: the
 * stale zoom's transitionend later snaps the map back to the OLD target (e.g. day 1 -> day 2 clicked
 * quickly lands on zoom 14 centred on day 1). Defer such moves until the zoom has finished.
 */
function whenZoomIdle(map: L.Map, move: () => void): void {
  // `_animatingZoom` / `_loaded` are Leaflet-private (no public equivalent); Leaflet is pinned via the lockfile.
  const priv = map as unknown as { _animatingZoom?: boolean; _loaded?: boolean };
  if (priv._animatingZoom) {
    // never act on a map that was removed while its zoom animation was still finishing
    map.once('zoomend', () => {
      if (priv._loaded) move();
    });
  } else move();
}

function clampLat(lat: number): number {
  return Math.max(-90, Math.min(90, Number.isFinite(lat) ? lat : 0));
}

function clampLng(lng: number): number {
  if (!Number.isFinite(lng)) return 0;
  return Math.max(-180, Math.min(180, lng));
}

function wrapLatLng(ll: L.LatLng): [number, number] {
  const wrapped = ll.wrap();
  return [
    Number(clampLat(wrapped.lat).toFixed(6)),
    Number(clampLng(wrapped.lng).toFixed(6)),
  ];
}

function segmentsIntersect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number
): boolean {
  const orient = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (qy - py) * (rx - qx) - (qx - px) * (ry - qy);
  const o1 = orient(ax, ay, bx, by, cx, cy);
  const o2 = orient(ax, ay, bx, by, dx, dy);
  const o3 = orient(cx, cy, dx, dy, ax, ay);
  const o4 = orient(cx, cy, dx, dy, bx, by);
  if ((o1 > 0 && o2 < 0 || o1 < 0 && o2 > 0) && (o3 > 0 && o4 < 0 || o3 < 0 && o4 > 0)) {
    return true;
  }
  return false;
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0.0001) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  const ex = px - projX;
  const ey = py - projY;
  return ex * ex + ey * ey;
}

export interface MapNode {
  key: string;
  type: 'block' | 'startHotel' | 'endHotel';
  title: string;
  location: string;
  /** What Google Maps gets: place + address only (no title). */
  mapsQuery: string;
  dateStr: string;
  lat: number | null;
  lng: number | null;
}

export interface ActiveTransitionHighlight {
  id: string;
  topic: string;
  fromLabel: string;
  toLabel: string;
  fromKey: string | null;
  toKey: string | null;
}

interface MapPanelProps {
  project: Project;
  blocks: TripBlock[];
  hotels: DayHotel[];
  selectedNodes: string[];
  activeTransition?: ActiveTransitionHighlight | null;
  /** Pending (unsaved) location drawn as a violet pin. */
  candidate?: MapCandidate | null;
  /** Stops the candidate would sit between; drawn as dashed violet links. */
  candidateLinks?: Array<{ lat: number; lng: number }>;
  /** The pin is an unsaved draft block (shown with a DRAFT tooltip). */
  candidateIsDraft?: boolean;
  readOnly?: boolean;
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

function TravelModeIcon({
  mode,
  className = 'w-3.5 h-3.5',
}: {
  mode: TravelMode;
  className?: string;
}) {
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
  activeTransition = null,
  candidate = null,
  candidateLinks = [],
  candidateIsDraft = false,
  readOnly = false,
  travelMode,
  mapWidthPct,
  onResizeMapWidthPct,
  onChangeTravelMode,
  onUpdateSelectedNodes,
}) => {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const glLayerRef = useRef<L.MaplibreGL | null>(null);
  const layerGroupRef = useRef<L.LayerGroup | null>(null);
  const drawingLayerGroupRef = useRef<L.LayerGroup | null>(null);
  const modeMenuRef = useRef<HTMLDivElement | null>(null);
  const modeBtnRef = useRef<HTMLButtonElement | null>(null);
  const dayStripRef = useRef<HTMLDivElement | null>(null);
  const drawOverlayRef = useRef<HTMLDivElement | null>(null);

  const onUpdateRef = useRef(onUpdateSelectedNodes);
  onUpdateRef.current = onUpdateSelectedNodes;
  const projectIdRef = useRef(project.id);
  projectIdRef.current = project.id;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  const [zoomLevel, setZoomLevel] = useState<number>(12);
  const [showModeMenu, setShowModeMenu] = useState(false);
  const [lastClickedDate, setLastClickedDate] = useState<string | null>(null);

  // Drawing tool state (Pan is default 'idle' mode — no Pan button)
  const [drawBoxExpanded, setDrawBoxExpanded] = useState(false);
  const [drawMode, setDrawMode] = useState<DrawMode>('idle');
  const [drawColor, setDrawColor] = useState<string>(DRAW_COLORS[0].hex);
  const [drawings, setDrawings] = useState<MapDrawingStroke[]>([]);
  const [snapshotSyncStatus, setSnapshotSyncStatus] = useState<
    'idle' | 'syncing' | 'synced' | 'error'
  >('idle');
  const drawingsRef = useRef<MapDrawingStroke[]>(drawings);
  drawingsRef.current = drawings;
  const drawModeRef = useRef<DrawMode>(drawMode);
  drawModeRef.current = drawMode;

  const activeStrokeRef = useRef<{
    id: string;
    color: string;
    points: Array<[number, number]>;
    lastPx: { x: number; y: number };
    haloLine: L.Polyline;
    mainLine: L.Polyline;
  } | null>(null);
  const isErasingPointerRef = useRef(false);
  const lastErasePxRef = useRef<{ x: number; y: number } | null>(null);
  const lastWheelZoomRef = useRef(0);
  const snapshotTimerRef = useRef<number | null>(null);
  const snapshotUploadSeqRef = useRef(0);
  const restoreReqIdRef = useRef(0);
  const drawingsReadyRef = useRef(false);

  const cancelActiveDrawGesture = useCallback(() => {
    isErasingPointerRef.current = false;
    lastErasePxRef.current = null;
    const active = activeStrokeRef.current;
    if (active) {
      activeStrokeRef.current = null;
      const drawGroup = drawingLayerGroupRef.current;
      if (drawGroup) {
        drawGroup.removeLayer(active.haloLine);
        drawGroup.removeLayer(active.mainLine);
      }
    }
  }, []);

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

  // Press Escape to return from Draw/Erase back to default Pan mode
  useEffect(() => {
    if (drawMode === 'idle') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDrawMode('idle');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawMode]);

  // Reset draw mode when entering read-only historical preview
  useEffect(() => {
    if (readOnly) {
      setDrawMode('idle');
    }
  }, [readOnly]);

  // Clean up any active in-progress stroke or erase drag when mode/project/readOnly changes or on unmount
  useEffect(() => {
    return () => {
      cancelActiveDrawGesture();
    };
  }, [drawMode, readOnly, project.id, cancelActiveDrawGesture]);

  // Attach native non-passive wheel listener to drawing overlay so zooming works without browser warnings
  useEffect(() => {
    const overlay = drawOverlayRef.current;
    if (!overlay || drawMode === 'idle' || readOnly) return;

    const onWheel = (e: WheelEvent) => {
      const map = mapRef.current;
      const container = mapContainerRef.current;
      if (!map || !container) return;
      if (e.deltaY === 0) return;
      e.preventDefault();
      const now = Date.now();
      if (now - lastWheelZoomRef.current < 120) return;
      lastWheelZoomRef.current = now;
      const rect = container.getBoundingClientRect();
      const ll = map.containerPointToLatLng(L.point(e.clientX - rect.left, e.clientY - rect.top));
      const delta = e.deltaY < 0 ? 1 : -1;
      map.setZoomAround(ll, map.getZoom() + delta);
    };

    overlay.addEventListener('wheel', onWheel, { passive: false });
    return () => overlay.removeEventListener('wheel', onWheel);
  }, [drawMode, readOnly]);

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
        mapsQuery: mapsPlaceQuery({ ...h, location: hotelPlace(h) }),
        dateStr: h.localDate,
        lat: h.lat,
        lng: h.lng,
      };
      map.set(key, node);
      list.push(node);
    }

    for (const b of blocks) {
      if (b.kind !== 'activity') continue;
      const key = `blk:${b.id}`;
      const dateStr = utcMsToZonedParts(b.startUtc, project.homeTimezone).dateStr;
      const node: MapNode = {
        key,
        type: 'block',
        title: b.topic,
        location: b.address || b.location || b.topic,
        mapsQuery: mapsPlaceQuery(b),
        dateStr,
        lat: b.lat,
        lng: b.lng,
      };
      map.set(key, node);
      list.push(node);
    }

    return { nodeByKey: map, allNodes: list };
  }, [blocks, hotels, project.homeTimezone]);

  const orderedSelected = useMemo(
    () => selectedNodes.map((k) => nodeByKey.get(k)).filter((n): n is MapNode => Boolean(n)),
    [selectedNodes, nodeByKey]
  );

  const [distanceUnit, setDistanceUnit] = useState<DistanceUnit>(loadDistanceUnit);
  const changeDistanceUnit = (u: DistanceUnit) => {
    setDistanceUnit(u);
    saveDistanceUnit(u);
  };

  const selectedWithCoords = useMemo(
    () => orderedSelected.filter((n) => n.lat !== null && n.lng !== null),
    [orderedSelected]
  );

  const legMeters = useMemo(() => {
    const legs: number[] = [];
    for (let i = 0; i < selectedWithCoords.length - 1; i++) {
      const a = selectedWithCoords[i];
      const b = selectedWithCoords[i + 1];
      legs.push(haversineMeters([a.lat!, a.lng!], [b.lat!, b.lng!]));
    }
    return legs;
  }, [selectedWithCoords]);
  const totalMeters = legMeters.reduce((sum, m) => sum + m, 0);

  const selectedCoordsKey = useMemo(
    () => selectedWithCoords.map((n) => `${n.lat!.toFixed(5)},${n.lng!.toFixed(5)}`).join(';'),
    [selectedWithCoords]
  );

  const transitionExpectedKeys = useMemo(() => {
    if (!activeTransition) return [] as string[];
    return [activeTransition.fromKey, activeTransition.toKey].filter((k): k is string => Boolean(k));
  }, [activeTransition]);

  const isTransitionHighlight = useMemo(() => {
    if (!activeTransition || transitionExpectedKeys.length === 0) return false;
    if (selectedNodes.length !== transitionExpectedKeys.length) return false;
    return transitionExpectedKeys.every((k, i) => selectedNodes[i] === k);
  }, [activeTransition, transitionExpectedKeys, selectedNodes]);
  const showLegDistances = legMeters.length > 0 && !isTransitionHighlight;
  // The pill on the line shows for a transition too (the Total in the dock does not).
  const showLegPills = legMeters.length > 0;

  const getTransitionPinRole = useCallback(
    (order: number, nodeKey: string): 'S' | 'E' => {
      if (!activeTransition) return order === 1 ? 'S' : 'E';
      if (activeTransition.fromKey && activeTransition.toKey) {
        return order === 1 ? 'S' : 'E';
      }
      if (activeTransition.fromKey && nodeKey === activeTransition.fromKey) return 'S';
      return 'E';
    },
    [activeTransition]
  );

  // Refs for latest render data needed by snapshot compositor
  const allNodesRef = useRef(allNodes);
  allNodesRef.current = allNodes;
  const orderedSelectedRef = useRef(orderedSelected);
  orderedSelectedRef.current = orderedSelected;
  const selectedWithCoordsRef = useRef(selectedWithCoords);
  selectedWithCoordsRef.current = selectedWithCoords;
  const selectedNodesRef = useRef(selectedNodes);
  selectedNodesRef.current = selectedNodes;
  const isTransitionHighlightRef = useRef(isTransitionHighlight);
  isTransitionHighlightRef.current = isTransitionHighlight;
  const getTransitionPinRoleRef = useRef(getTransitionPinRole);
  getTransitionPinRoleRef.current = getTransitionPinRole;

  // Determine all days represented by currently selected stops (supports multi-day highlighting!)
  const activeDateSet = useMemo(() => {
    const set = new Set<string>();
    for (const n of orderedSelected) {
      if (n.dateStr) set.add(n.dateStr);
    }
    return set;
  }, [orderedSelected]);

  // Day to center inside the scrollable Day | 1 | 2 | 3 ... strip
  const focusDayDate = useMemo(() => {
    if (lastClickedDate && activeDateSet.has(lastClickedDate)) {
      return lastClickedDate;
    }
    for (let i = orderedSelected.length - 1; i >= 0; i--) {
      const d = orderedSelected[i].dateStr;
      if (d && project.dates.includes(d)) return d;
    }
    for (const d of project.dates) {
      if (activeDateSet.has(d)) return d;
    }
    return null;
  }, [lastClickedDate, activeDateSet, orderedSelected, project.dates]);

  const centerDayButton = useCallback((dateStr: string | null) => {
    const strip = dayStripRef.current;
    if (!strip || !dateStr) return;
    const btn = Array.from(strip.querySelectorAll<HTMLElement>('[data-day-btn]')).find(
      (el) => el.dataset.dayBtn === dateStr
    );
    if (!btn) return;
    const stripRect = strip.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const btnOffsetWithinScroll = strip.scrollLeft + (btnRect.left - stripRect.left);
    const targetLeft = Math.max(
      0,
      btnOffsetWithinScroll - strip.clientWidth / 2 + btnRect.width / 2
    );
    strip.scrollTo({ left: targetLeft, behavior: 'smooth' });
  }, []);

  useEffect(() => {
    centerDayButton(focusDayDate);
  }, [focusDayDate, project.dates.length, centerDayButton]);

  useEffect(() => {
    const strip = dayStripRef.current;
    if (!strip) return;
    const ro = new ResizeObserver(() => {
      centerDayButton(focusDayDate);
    });
    ro.observe(strip);
    return () => ro.disconnect();
  }, [focusDayDate, centerDayButton]);

  // Composite live map viewport (basemap + curved arrows + pins + drawings) & sync to server for MCP
  const captureAndSyncSnapshot = useCallback(() => {
    if (readOnlyRef.current || !drawingsReadyRef.current) return;
    if (snapshotTimerRef.current !== null) {
      window.clearTimeout(snapshotTimerRef.current);
      snapshotTimerRef.current = null;
    }
    const map = mapRef.current;
    const container = mapContainerRef.current;
    if (!map || !container) return;

    const w = container.clientWidth;
    const h = container.clientHeight;
    if (w < 40 || h < 40) return;

    // Keep snapshot compact (< 650 KB) so reverse proxies (1 MB default body limit) never return 413
    const scale = Math.min(1, 960 / w, 960 / h);
    const outW = Math.max(1, Math.round(w * scale));
    const outH = Math.max(1, Math.round(h * scale));

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Neutral map backdrop
    ctx.fillStyle = '#f1f5f9';
    ctx.fillRect(0, 0, outW, outH);

    // Layer 1: Basemap (MapLibre WebGL canvas or OSM fallback tiles)
    const cRect = container.getBoundingClientRect();
    let drewBasemap = false;
    try {
      const glCanvas = glLayerRef.current?.getCanvas();
      if (glCanvas && glCanvas.width > 0 && glCanvas.height > 0) {
        const gRect = glCanvas.getBoundingClientRect();
        if (gRect.width > 0 && gRect.height > 0) {
          const dx = (gRect.left - cRect.left) * scale;
          const dy = (gRect.top - cRect.top) * scale;
          const dw = gRect.width * scale;
          const dh = gRect.height * scale;
          ctx.drawImage(glCanvas, dx, dy, dw, dh);
          drewBasemap = true;
        }
      }
    } catch {
      // ignore WebGL readback issue
    }

    if (!drewBasemap) {
      const tileImgs = container.querySelectorAll<HTMLImageElement>('img.leaflet-tile-loaded');
      tileImgs.forEach((img) => {
        try {
          if (!img.complete || img.naturalWidth === 0) return;
          const r = img.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return;
          ctx.drawImage(
            img,
            (r.left - cRect.left) * scale,
            (r.top - cRect.top) * scale,
            r.width * scale,
            r.height * scale
          );
        } catch {
          // ignore tainted cross-origin raster tile
        }
      });
    }

    const selCoords = selectedWithCoordsRef.current;
    const isTrans = isTransitionHighlightRef.current;
    const routeColor = isTrans ? '#4f46e5' : '#059669';

    // Layer 2: Curved dashed directional arrows between consecutive selected stops
    if (selCoords.length >= 2) {
      for (let i = 0; i < selCoords.length - 1; i++) {
        const a = selCoords[i];
        const b = selCoords[i + 1];
        const curve = buildCurvedArrowSegment(map, [a.lat!, a.lng!], [b.lat!, b.lng!]);
        if (!curve || curve.latLngs.length < 2) continue;

        const pts = curve.latLngs.map((ll) => {
          const pt = map.latLngToContainerPoint(ll);
          return { x: pt.x * scale, y: pt.y * scale };
        });

        // White halo
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k].x, pts[k].y);
        ctx.strokeStyle = 'rgba(255,255,255,0.75)';
        ctx.lineWidth = 5 * scale;
        ctx.lineCap = 'round';
        ctx.stroke();

        // Dashed colored curve
        ctx.setLineDash([6 * scale, 5 * scale]);
        ctx.strokeStyle = routeColor;
        ctx.lineWidth = 2.6 * scale;
        ctx.stroke();
        ctx.restore();

        // Directional arrowhead
        const aPt = map.latLngToContainerPoint(curve.arrowPos);
        ctx.save();
        ctx.translate(aPt.x * scale, aPt.y * scale);
        ctx.rotate((curve.angleDeg * Math.PI) / 180);
        ctx.scale(scale, scale);
        ctx.beginPath();
        ctx.moveTo(-5, -5);
        ctx.lineTo(5, 0);
        ctx.lineTo(-5, 5);
        ctx.lineTo(-2.2, 0);
        ctx.closePath();
        ctx.fillStyle = routeColor;
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.4;
        ctx.stroke();
        ctx.restore();
      }
    }

    // Layer 3: Unselected context pins
    const selSet = new Set(selectedNodesRef.current);
    for (const n of allNodesRef.current) {
      if (selSet.has(n.key) || n.lat === null || n.lng === null) continue;
      const p = map.latLngToContainerPoint([n.lat, n.lng]);
      const px = p.x * scale;
      const py = p.y * scale;
      if (px < -20 || py < -20 || px > outW + 20 || py > outH + 20) continue;
      ctx.save();
      ctx.beginPath();
      ctx.arc(px, py, 6.5 * scale, 0, Math.PI * 2);
      ctx.fillStyle = n.type !== 'block' ? 'rgba(225,29,72,0.78)' : 'rgba(100,116,139,0.78)';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2 * scale;
      ctx.stroke();
      ctx.restore();
    }

    // Layer 4: Selected numbered (or S/E transition) pins
    const coordGroups = new Map<string, Array<{ node: MapNode; order: number }>>();
    orderedSelectedRef.current.forEach((n, idx) => {
      if (n.lat === null || n.lng === null) return;
      const bucketKey = `${n.lat.toFixed(4)},${n.lng.toFixed(4)}`;
      const arr = coordGroups.get(bucketKey) ?? [];
      arr.push({ node: n, order: idx + 1 });
      coordGroups.set(bucketKey, arr);
    });

    const isSinglePointerSnap = !isTrans && orderedSelectedRef.current.length === 1;

    coordGroups.forEach((entries) => {
      const first = entries[0].node;
      const p = map.latLngToContainerPoint([first.lat!, first.lng!]);
      const px = p.x * scale;
      const py = p.y * scale;
      if (px < -30 || py < -30 || px > outW + 30 || py > outH + 30) return;

      const isHotel = entries.some((e) => e.node.type !== 'block');
      const bg = isTrans ? '#4f46e5' : isHotel ? '#e11d48' : '#059669';

      if (isSinglePointerSnap) {
        // Single-selection teardrop map pointer (no "1" label)
        ctx.save();
        ctx.translate(px, py);
        ctx.scale(scale, scale);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.bezierCurveTo(-9, -10, -12, -16, -12, -21);
        ctx.arc(0, -21, 12, Math.PI, 0, false);
        ctx.bezierCurveTo(12, -16, 9, -10, 0, 0);
        ctx.closePath();
        ctx.fillStyle = bg;
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2.4;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(0, -21, 4.2, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.restore();
        return;
      }

      const label = isTrans
        ? entries.map((e) => getTransitionPinRoleRef.current(e.order, e.node.key)).join('·')
        : entries.map((e) => e.order).join('·');

      const pillH = 24 * scale;
      const pillW = Math.max(pillH, (14 + label.length * 7.5) * scale);
      const r = pillH / 2;

      ctx.save();
      ctx.beginPath();
      ctx.roundRect(px - pillW / 2, py - pillH / 2, pillW, pillH, r);
      ctx.fillStyle = bg;
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2.5 * scale;
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.font = `700 ${Math.max(9, Math.round(12 * scale))}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, px, py + 0.5 * scale);
      ctx.restore();
    });

    // Layer 5: User hand-drawn geo-anchored strokes
    for (const stroke of drawingsRef.current) {
      if (stroke.points.length < 2) continue;
      const pts = stroke.points.map((ll) => {
        const pt = map.latLngToContainerPoint(ll);
        return { x: pt.x * scale, y: pt.y * scale };
      });
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      ctx.strokeStyle = 'rgba(255,255,255,0.68)';
      ctx.lineWidth = 6 * scale;
      ctx.stroke();

      ctx.strokeStyle = stroke.color;
      ctx.lineWidth = 3.5 * scale;
      ctx.stroke();
      ctx.restore();
    }

    let dataUrl = '';
    let finalW = outW;
    let finalH = outH;
    try {
      // Encode as compact JPEG (typically 100–250 KB vs 1.2–2 MB for PNG) so it stays well under 1 MB reverse-proxy limits
      dataUrl = canvas.toDataURL('image/jpeg', 0.82);
      if (dataUrl.length > 620_000) {
        dataUrl = canvas.toDataURL('image/jpeg', 0.65);
      }
      if (dataUrl.length > 620_000) {
        const downScale = Math.min(1, 640 / outW, 640 / outH);
        const nextW = Math.max(1, Math.round(outW * downScale));
        const nextH = Math.max(1, Math.round(outH * downScale));
        const smallCanvas = document.createElement('canvas');
        smallCanvas.width = nextW;
        smallCanvas.height = nextH;
        const sCtx = smallCanvas.getContext('2d');
        if (sCtx) {
          sCtx.drawImage(canvas, 0, 0, nextW, nextH);
          dataUrl = smallCanvas.toDataURL('image/jpeg', 0.62);
          finalW = nextW;
          finalH = nextH;
        }
      }
    } catch (err) {
      console.warn('TripCanvas map snapshot capture failed:', err);
      setSnapshotSyncStatus('error');
      return;
    }
    if (!dataUrl) {
      console.warn('TripCanvas map snapshot capture returned empty payload.');
      setSnapshotSyncStatus('error');
      return;
    }

    const bounds = map.getBounds();
    const wrappedCenter = map.getCenter().wrap();
    const zoom = map.getZoom();
    const swWrapped = bounds.getSouthWest().wrap();
    const neWrapped = bounds.getNorthEast().wrap();
    const spansFullWorld = Math.abs(bounds.getEast() - bounds.getWest()) >= 360;

    const uploadSeq = ++snapshotUploadSeqRef.current;
    setSnapshotSyncStatus('syncing');
    const targetProjectId = projectIdRef.current;

    void uploadMapSnapshotApi(targetProjectId, {
      imageBase64: dataUrl,
      width: finalW,
      height: finalH,
      zoom,
      center: { lat: clampLat(wrappedCenter.lat), lng: clampLng(wrappedCenter.lng) },
      bounds: {
        north: clampLat(bounds.getNorth()),
        south: clampLat(bounds.getSouth()),
        east: spansFullWorld ? 180 : clampLng(neWrapped.lng),
        west: spansFullWorld ? -180 : clampLng(swWrapped.lng),
      },
      drawings: drawingsRef.current,
    })
      .then(() => {
        if (uploadSeq !== snapshotUploadSeqRef.current) return;
        setSnapshotSyncStatus('synced');
      })
      .catch((err) => {
        console.warn('TripCanvas map snapshot sync failed:', err);
        if (uploadSeq !== snapshotUploadSeqRef.current) return;
        setSnapshotSyncStatus('error');
      });
  }, []);

  const scheduleSnapshotSync = useCallback(
    (delayMs = 650) => {
      if (readOnlyRef.current || !drawingsReadyRef.current) return;
      if (snapshotTimerRef.current !== null) {
        window.clearTimeout(snapshotTimerRef.current);
      }
      snapshotTimerRef.current = window.setTimeout(() => {
        snapshotTimerRef.current = null;
        captureAndSyncSnapshot();
      }, delayMs);
    },
    [captureAndSyncSnapshot]
  );

  // Restore saved drawings for the active project on reload / project switch
  useEffect(() => {
    const reqId = ++restoreReqIdRef.current;
    snapshotUploadSeqRef.current += 1;
    drawingsReadyRef.current = false;
    if (snapshotTimerRef.current !== null) {
      window.clearTimeout(snapshotTimerRef.current);
      snapshotTimerRef.current = null;
    }
    drawingsRef.current = [];
    setDrawings([]);
    setDrawMode('idle');
    setLastClickedDate(null);
    setSnapshotSyncStatus('idle');

    if (readOnly) {
      drawingsReadyRef.current = true;
      return;
    }

    fetchMapSnapshotMetaApi(project.id)
      .then((meta) => {
        if (reqId !== restoreReqIdRef.current) return;
        const restored =
          meta && meta.projectId === project.id && Array.isArray(meta.drawings)
            ? meta.drawings
            : [];
        if (restored.length > 0) {
          setDrawings((prev) => {
            const next =
              prev.length > 0
                ? [...restored, ...prev].slice(0, MAX_CLIENT_STROKES)
                : restored.slice(0, MAX_CLIENT_STROKES);
            drawingsRef.current = next;
            return next;
          });
        }
        drawingsReadyRef.current = true;
        scheduleSnapshotSync(800);
      })
      .catch(() => {
        if (reqId !== restoreReqIdRef.current) return;
        drawingsReadyRef.current = true;
      });
  }, [project.id, readOnly, scheduleSnapshotSync]);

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
        crossOrigin: 'anonymous',
        attribution: '&copy; OpenStreetMap contributors',
      }).addTo(map);
    };

    if (supportsWebGL2()) {
      const candidate = maplibreGL({
        style: OPENFREEMAP_LIBERTY_STYLE,
        canvasContextAttributes: { preserveDrawingBuffer: true },
      });
      try {
        candidate.addTo(map);
        glLayerRef.current = candidate;
        const glMap = candidate.getMaplibreMap();
        let styleLoaded = false;
        let fellBack = false;
        glMap?.once('load', () => {
          styleLoaded = true;
          scheduleSnapshotSync(450);
        });
        glMap?.on('idle', () => {
          if (styleLoaded) {
            scheduleSnapshotSync(600);
          }
        });
        glMap?.on('error', () => {
          if (styleLoaded || fellBack || mapRef.current !== map) return;
          fellBack = true;
          try {
            map.removeLayer(candidate);
          } catch {
            // ignore cleanup error
          }
          glLayerRef.current = null;
          addOsmFallback();
        });
      } catch {
        try {
          if (map.hasLayer(candidate)) {
            map.removeLayer(candidate);
          }
        } catch {
          // ignore cleanup error
        }
        glLayerRef.current = null;
        addOsmFallback();
      }
    } else {
      addOsmFallback();
    }

    const group = L.layerGroup().addTo(map);
    const drawGroup = L.layerGroup().addTo(map);

    map.on('zoomend', () => {
      setZoomLevel(map.getZoom());
      scheduleSnapshotSync(650);
    });
    map.on('moveend', () => {
      scheduleSnapshotSync(650);
    });

    mapRef.current = map;
    layerGroupRef.current = group;
    drawingLayerGroupRef.current = drawGroup;

    const ro = new ResizeObserver(() => {
      map.invalidateSize({ animate: false });
    });
    ro.observe(container);

    return () => {
      snapshotUploadSeqRef.current += 1;
      if (snapshotTimerRef.current !== null) {
        window.clearTimeout(snapshotTimerRef.current);
        snapshotTimerRef.current = null;
      }
      ro.disconnect();
      glLayerRef.current = null;
      try {
        map.remove();
      } finally {
        mapRef.current = null;
        layerGroupRef.current = null;
        drawingLayerGroupRef.current = null;
      }
    };
  }, [scheduleSnapshotSync]);

  // Toggle Leaflet map dragging/dblclick based on drawMode (Pan is default 'idle' mode)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (drawMode === 'idle') {
      map.dragging.enable();
      map.doubleClickZoom.enable();
    } else {
      map.dragging.disable();
      map.doubleClickZoom.disable();
    }
    return () => {
      if (mapRef.current) {
        mapRef.current.dragging.enable();
        mapRef.current.doubleClickZoom.enable();
      }
    };
  }, [drawMode]);

  // Render geo-anchored user drawing strokes (pan & zoom natively with Leaflet)
  useEffect(() => {
    const drawGroup = drawingLayerGroupRef.current;
    if (!drawGroup) return;

    drawGroup.clearLayers();
    for (const stroke of drawings) {
      if (stroke.points.length < 2) continue;
      L.polyline(stroke.points, {
        color: '#ffffff',
        weight: 6,
        opacity: 0.65,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false,
      }).addTo(drawGroup);
      L.polyline(stroke.points, {
        color: stroke.color,
        weight: 3.5,
        opacity: 0.92,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false,
      }).addTo(drawGroup);
    }

    if (drawingsReadyRef.current) {
      scheduleSnapshotSync(250);
    }
  }, [drawings, scheduleSnapshotSync]);

  // Pending-location pin (Locate / Find-a-day). Distinct violet "star" pin + dashed links.
  const candidateGroupRef = useRef<L.LayerGroup | null>(null);
  const candidateLinksKey = candidateLinks.map((p) => `${p.lat},${p.lng}`).join(';');
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!candidateGroupRef.current || !map.hasLayer(candidateGroupRef.current)) {
      candidateGroupRef.current = L.layerGroup().addTo(map);
    }
    const g = candidateGroupRef.current;
    g.clearLayers();
    if (!candidate) return;
    const c: [number, number] = [candidate.lat, candidate.lng];
    for (const p of candidateLinks) {
      L.polyline([c, [p.lat, p.lng]], {
        color: '#7c3aed',
        weight: 2.4,
        opacity: 0.85,
        dashArray: '2 6',
        lineCap: 'round',
        interactive: false,
      }).addTo(g);
    }
    const icon = L.divIcon({
      className: 'trip-pin-icon',
      html: `<div data-testid="candidate-pin" style="position:relative;width:34px;height:34px;display:flex;align-items:center;justify-content:center;"><span style="position:absolute;inset:0;border-radius:9999px;background:rgba(124,58,237,0.22);animation:candidate-pulse 1.8s ease-out infinite;"></span><div style="position:relative;width:24px;height:24px;border-radius:9999px;background:#7c3aed;border:2.5px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,0.4);display:flex;align-items:center;justify-content:center;"><svg width="12" height="12" viewBox="0 0 24 24" fill="#fff"><path d="M12 2l2.9 6.6 7.1.6-5.4 4.7 1.6 7-6.2-3.7-6.2 3.7 1.6-7L2 9.2l7.1-.6z"/></svg></div></div>`,
      iconSize: [34, 34],
      iconAnchor: [17, 17],
    });
    L.marker(c, { icon, zIndexOffset: 900 })
      .bindTooltip(
        safeTooltipEl(
          candidateIsDraft
            ? `DRAFT: ${candidate.label} (not saved)`
            : `${candidate.label}${candidate.source === 'locate' ? ' (located — not saved yet)' : ' (candidate)'}`
        ),
        { direction: 'top', offset: [0, -12] }
      )
      .addTo(g);
  }, [candidate, candidateLinks, candidateLinksKey, candidateIsDraft]);

  // Bring the candidate into view (after the selection effects have settled).
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !candidate) return;
    const t = window.setTimeout(() => {
      const pts: Array<[number, number]> = [[candidate.lat, candidate.lng]];
      candidateLinks.forEach((p) => pts.push([p.lat, p.lng]));
      if (candidate.source === 'finder') {
        selectedWithCoordsRef.current.forEach((n) => pts.push([n.lat!, n.lng!]));
      }
      whenZoomIdle(map, () => {
        if (pts.length > 1) {
          map.fitBounds(L.latLngBounds(pts), { padding: [70, 70], maxZoom: 15, animate: true });
        } else {
          map.setView(pts[0], Math.max(map.getZoom(), 15), { animate: true });
        }
      });
    }, 450);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidate?.lat, candidate?.lng, candidateLinksKey]);

  // Places only show when exactly one block is selected (never in multi-select / route view).
  const focusedBlock = useMemo(() => {
    if (isTransitionHighlight || selectedNodes.length !== 1) return null;
    const k = selectedNodes[0];
    if (!k.startsWith('blk:')) return null;
    const b = blocks.find((x) => x.id === k.slice(4));
    return b && b.kind === 'activity' ? b : null;
  }, [selectedNodes, blocks, isTransitionHighlight]);
  const focusedPlaces = focusedBlock?.places;
  const hoveredPlaceId = useHoveredPlace();
  const placesGroupRef = useRef<L.LayerGroup | null>(null);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    // The map can be torn down and rebuilt (StrictMode), so re-attach if our group is stale.
    if (!placesGroupRef.current || !map.hasLayer(placesGroupRef.current)) {
      placesGroupRef.current = L.layerGroup().addTo(map);
    }
    const g = placesGroupRef.current;
    g.clearLayers();
    if (!focusedBlock) return;
    (focusedPlaces ?? []).forEach((pl, i) => {
      if (pl.lat === null || pl.lng === null) return;
      const hot = pl.id === hoveredPlaceId;
      const size = hot ? 28 : 20;
      const Icon = PLACE_ICONS[pl.type];
      const svg = renderToStaticMarkup(
        <Icon className={hot ? 'w-4 h-4' : 'w-3 h-3'} />
      );
      const icon = L.divIcon({
        className: 'trip-pin-icon',
        html: `<div style="width:${size}px;height:${size}px;border-radius:${hot ? 9 : 6}px;background:${hot ? '#d97706' : '#f59e0b'};color:#fff;display:flex;align-items:center;justify-content:center;border:2px solid #fff;box-shadow:${hot ? '0 0 0 4px rgba(245,158,11,0.35),0 2px 8px rgba(0,0,0,0.4)' : '0 1px 4px rgba(0,0,0,0.3)'};opacity:${hot ? 1 : 0.88};">${svg}</div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
      });
      const marker = L.marker([pl.lat, pl.lng], { icon, zIndexOffset: hot ? 400 : 100 + i })
        .bindTooltip(safeTooltipEl(`${i + 1}. ${pl.title || 'Untitled place'}`), {
          direction: 'top',
          offset: [0, hot ? -10 : -4],
        })
        .addTo(g);
      if (hot) marker.openTooltip();
    });
  }, [focusedBlock, focusedPlaces, hoveredPlaceId]);

  // Render curved directional stop connectors and markers on Leaflet (no road routing)
  useEffect(() => {
    const map = mapRef.current;
    const group = layerGroupRef.current;
    if (!map || !group) return;

    group.clearLayers();
    const selectedSet = new Set(selectedNodes);
    const routeColor = isTransitionHighlight ? '#4f46e5' : '#059669';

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
          color: routeColor,
          weight: 2.6,
          opacity: 0.92,
          dashArray: '6 5',
          interactive: false,
        }).addTo(group);

        const arrowIcon = L.divIcon({
          className: 'trip-pin-icon',
          html: `<div style="width:16px;height:16px;display:flex;align-items:center;justify-content:center;transform:rotate(${curve.angleDeg.toFixed(1)}deg);"><svg width="14" height="14" viewBox="0 0 14 14"><path d="M 2 2 L 12 7 L 2 12 L 4.8 7 Z" fill="${routeColor}" stroke="#ffffff" stroke-width="1.4" stroke-linejoin="round"/></svg></div>`,
          iconSize: [16, 16],
          iconAnchor: [8, 8],
        });

        L.marker(curve.arrowPos, {
          icon: arrowIcon,
          interactive: false,
          keyboard: false,
          zIndexOffset: 250,
        }).addTo(group);

        // Skip the pill when the leg is too short on screen to fit it beside pins and arrow.
        const legPx = map
          .latLngToContainerPoint([a.lat!, a.lng!])
          .distanceTo(map.latLngToContainerPoint([b.lat!, b.lng!]));
        if (showLegPills && legPx >= 70) {
          const label = formatDistance(
            haversineMeters([a.lat!, a.lng!], [b.lat!, b.lng!]),
            distanceUnit
          );
          const pillIcon = L.divIcon({
            className: 'trip-pin-icon',
            html: `<div data-testid="leg-distance" style="transform:translate(-50%,-50%);display:inline-block;white-space:nowrap;padding:1px 7px;border-radius:9999px;background:#fff;border:1px solid ${isTransitionHighlight ? '#c7d2fe' : '#a7f3d0'};color:${isTransitionHighlight ? '#4338ca' : '#047857'};font:700 11px/18px system-ui,sans-serif;font-variant-numeric:tabular-nums;box-shadow:0 1px 3px rgba(0,0,0,.18);">${label}</div>`,
            iconSize: [0, 0],
          });
          L.marker(curve.latLngs[Math.floor(curve.latLngs.length * 0.4)], {
            icon: pillIcon,
            interactive: false,
            keyboard: false,
            zIndexOffset: 240,
          }).addTo(group);
        }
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
        if (drawModeRef.current !== 'idle') return;
        onUpdateRef.current([...selectedNodes, n.key]);
      });
    });

    // 3. Ordered selected pins (or S / E Start & End pins for active transition)
    const coordGroups = new Map<string, Array<{ node: MapNode; order: number }>>();
    orderedSelected.forEach((n, idx) => {
      if (n.lat === null || n.lng === null) return;
      const bucketKey = `${n.lat.toFixed(4)},${n.lng.toFixed(4)}`;
      const arr = coordGroups.get(bucketKey) ?? [];
      arr.push({ node: n, order: idx + 1 });
      coordGroups.set(bucketKey, arr);
    });

    const isSinglePointer = !isTransitionHighlight && orderedSelected.length === 1;

    coordGroups.forEach((entries) => {
      const first = entries[0].node;
      const isHotel = entries.some((e) => e.node.type !== 'block');
      const bg = isTransitionHighlight ? '#4f46e5' : isHotel ? '#e11d48' : '#059669';

      let icon: L.DivIcon;
      if (isSinglePointer) {
        icon = L.divIcon({
          className: 'trip-pin-icon',
          html: `<div style="width:28px;height:36px;filter:drop-shadow(0 3px 6px rgba(15,23,42,0.35));"><svg width="28" height="36" viewBox="0 0 28 36"><path d="M14 2C7.4 2 2 7.4 2 14c0 8.5 12 20 12 20s12-11.5 12-20C26 7.4 20.6 2 14 2z" fill="${bg}" stroke="#ffffff" stroke-width="2.4"/><circle cx="14" cy="13.5" r="4.2" fill="#ffffff"/></svg></div>`,
          iconSize: [28, 36],
          iconAnchor: [14, 34],
          tooltipAnchor: [0, -32],
        });
      } else {
        const label = isTransitionHighlight
          ? entries.map((e) => getTransitionPinRole(e.order, e.node.key)).join('·')
          : entries.map((e) => e.order).join('·');
        const width = entries.length > 1 ? Math.max(32, 16 + label.length * 7) : 26;
        icon = L.divIcon({
          className: 'trip-pin-icon',
          html: `<div style="min-width:${width}px;height:26px;padding:0 6px;border-radius:9999px;background:${bg};color:#ffffff;font-weight:700;font-size:12px;display:flex;align-items:center;justify-content:center;border:2.5px solid #ffffff;box-shadow:0 2px 8px rgba(0,0,0,0.35);white-space:nowrap;">${label}</div>`,
          iconSize: [width, 26],
          iconAnchor: [width / 2, 13],
        });
      }

      const marker = L.marker([first.lat!, first.lng!], {
        icon,
        zIndexOffset: 500 + entries[entries.length - 1].order,
      }).addTo(group);
      const tooltipText = isSinglePointer
        ? first.title
        : isTransitionHighlight
          ? entries
              .map(
                (e) =>
                  `${getTransitionPinRole(e.order, e.node.key) === 'S' ? 'Start' : 'End'}: ${e.node.title}`
              )
              .join(' / ')
          : entries.map((e) => `#${e.order}: ${e.node.title}`).join(' / ');
      marker.bindTooltip(safeTooltipEl(tooltipText), { direction: 'top' });
      marker.on('click', () => {
        if (drawModeRef.current !== 'idle') return;
        const removeKeys = new Set(entries.map((e) => e.node.key));
        onUpdateRef.current(selectedNodes.filter((k) => !removeKeys.has(k)));
      });
    });

    scheduleSnapshotSync(650);
  }, [
    allNodes,
    orderedSelected,
    selectedWithCoords,
    selectedNodes,
    isTransitionHighlight,
    getTransitionPinRole,
    scheduleSnapshotSync,
    distanceUnit,
    showLegPills,
    zoomLevel, // pill visibility depends on on-screen leg length
  ]);

  const fitBounds = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    const pts =
      selectedWithCoords.length > 0
        ? selectedWithCoords
        : allNodes.filter((n) => n.lat !== null && n.lng !== null);
    if (pts.length === 0) return;
    if (pts.length === 1) {
      whenZoomIdle(map, () => map.setView([pts[0].lat!, pts[0].lng!], 14, { animate: true }));
      return;
    }
    const bounds = L.latLngBounds(pts.map((p) => [p.lat!, p.lng!] as [number, number]));
    whenZoomIdle(map, () =>
      map.fitBounds(bounds, {
        paddingTopLeft: [48, 56],
        paddingBottomRight: [54, 48],
        maxZoom: 15,
      })
    );
  }, [selectedWithCoords, allNodes]);

  useEffect(() => {
    if (selectedCoordsKey) {
      fitBounds();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCoordsKey, project.id]);

  // --- Drawing / Erasing Overlay Pointer Handlers ---
  const eraseNearPoint = useCallback((clientX: number, clientY: number) => {
    const map = mapRef.current;
    const container = mapContainerRef.current;
    if (!map || !container || drawingsRef.current.length === 0) return;

    const rect = container.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const prevPx = lastErasePxRef.current;
    lastErasePxRef.current = { x: px, y: py };
    const hitRadiusSq = 14 * 14;

    const hitIds = new Set<string>();
    for (const stroke of drawingsRef.current) {
      const screenPts = stroke.points.map((ll) => map.latLngToContainerPoint(ll));
      for (let i = 0; i < screenPts.length - 1; i++) {
        const a = screenPts[i];
        const b = screenPts[i + 1];
        if (
          pointToSegmentDistSq(px, py, a.x, a.y, b.x, b.y) <= hitRadiusSq ||
          (prevPx && segmentsIntersect(prevPx.x, prevPx.y, px, py, a.x, a.y, b.x, b.y))
        ) {
          hitIds.add(stroke.id);
          break;
        }
      }
    }

    if (hitIds.size > 0) {
      setDrawings((prev) => prev.filter((s) => !hitIds.has(s.id)));
    }
  }, []);

  const handleDrawOverlayPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || readOnly) return;
    const map = mapRef.current;
    const drawGroup = drawingLayerGroupRef.current;
    const container = mapContainerRef.current;
    if (!map || !drawGroup || !container) return;

    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);

    if (drawMode === 'erase') {
      isErasingPointerRef.current = true;
      lastErasePxRef.current = null;
      eraseNearPoint(e.clientX, e.clientY);
      return;
    }

    if (drawMode === 'draw') {
      cancelActiveDrawGesture();
      const rect = container.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const startPt = wrapLatLng(map.containerPointToLatLng(L.point(x, y)));

      const haloLine = L.polyline([startPt], {
        color: '#ffffff',
        weight: 6,
        opacity: 0.65,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false,
      }).addTo(drawGroup);
      const mainLine = L.polyline([startPt], {
        color: drawColor,
        weight: 3.5,
        opacity: 0.92,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false,
      }).addTo(drawGroup);

      activeStrokeRef.current = {
        id: `strk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        color: drawColor,
        points: [startPt],
        lastPx: { x, y },
        haloLine,
        mainLine,
      };
    }
  };

  const handleDrawOverlayPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const map = mapRef.current;
    const container = mapContainerRef.current;
    if (!map || !container) return;

    if ((e.buttons & 1) === 0) {
      if (isErasingPointerRef.current || activeStrokeRef.current) {
        finishActiveStroke();
      }
      return;
    }

    if (drawMode === 'erase' && isErasingPointerRef.current) {
      eraseNearPoint(e.clientX, e.clientY);
      return;
    }

    const active = activeStrokeRef.current;
    if (!active) return;
    if (active.points.length >= MAX_CLIENT_POINTS_PER_STROKE) return;

    const rect = container.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (Math.hypot(x - active.lastPx.x, y - active.lastPx.y) < 3) return;

    active.lastPx = { x, y };
    const nextPt = wrapLatLng(map.containerPointToLatLng(L.point(x, y)));
    active.points.push(nextPt);
    active.haloLine.addLatLng(nextPt);
    active.mainLine.addLatLng(nextPt);
  };

  const finishActiveStroke = (e?: React.PointerEvent<HTMLDivElement>) => {
    if (e && e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    isErasingPointerRef.current = false;
    lastErasePxRef.current = null;
    const active = activeStrokeRef.current;
    if (!active) return;
    activeStrokeRef.current = null;

    const drawGroup = drawingLayerGroupRef.current;
    if (drawGroup) {
      drawGroup.removeLayer(active.haloLine);
      drawGroup.removeLayer(active.mainLine);
    }

    const map = mapRef.current;
    let pts = active.points;
    if (pts.length === 1 && map) {
      // Allow single-tap dot markings by adding a 2px offset point
      const p = map.latLngToContainerPoint(pts[0]);
      const pt2 = wrapLatLng(map.containerPointToLatLng(L.point(p.x + 2, p.y + 1)));
      pts = [pts[0], pt2];
    }

    if (pts.length >= 2) {
      const committed: MapDrawingStroke = {
        id: active.id,
        color: active.color,
        points: pts.slice(0, MAX_CLIENT_POINTS_PER_STROKE),
      };
      setDrawings((prev) => [...prev, committed].slice(-MAX_CLIENT_STROKES));
    }
  };

  const googleMapsUrl = useMemo(() => {
    const locs = orderedSelected.map((n) => n.mapsQuery).filter(Boolean);
    if (locs.length === 0) return null;
    if (locs.length === 1) return buildGoogleMapsPlaceUrl(locs[0]);
    return buildGoogleMapsDirectionsUrl({
      origin: locs[0],
      destination: locs[locs.length - 1],
      waypoints: locs.slice(1, -1),
      mode: travelMode,
    });
  }, [orderedSelected, travelMode]);

  const getDayNodeKeys = useCallback(
    (dateStr: string): string[] => {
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
      return seq;
    },
    [blocks, hotels, project.homeTimezone]
  );

  const handleSelectDayPath = (dateStr: string, additive: boolean) => {
    setLastClickedDate(dateStr);
    const dayKeys = getDayNodeKeys(dateStr);
    if (!additive) {
      onUpdateSelectedNodes(dayKeys);
      return;
    }
    // Shift/Cmd/Ctrl+Click toggles this day's stops in multi-day view
    const dayKeySet = new Set(dayKeys);
    const alreadyActive = activeDateSet.has(dateStr);
    if (alreadyActive) {
      onUpdateSelectedNodes(selectedNodes.filter((k) => !dayKeySet.has(k)));
    } else {
      const existing = new Set(selectedNodes);
      const merged = [...selectedNodes, ...dayKeys.filter((k) => !existing.has(k))];
      onUpdateSelectedNodes(merged);
    }
  };

  const activeModeLabel = TRAVEL_MODES.find((m) => m.id === travelMode)?.label ?? 'Transit';
  const singleSelectedNode =
    !isTransitionHighlight && orderedSelected.length === 1 ? orderedSelected[0] : null;

  return (
    <div
      className="h-full min-h-[420px] md:min-h-0 bg-white flex flex-col overflow-hidden"
      data-testid="map-panel"
    >
      {/* Compact Map Header: Dynamic Title (Selected Stop or Ordered Visit Map) + S/M/L + Folded Mode & Google Maps Split Button */}
      <div className="shrink-0 px-3 py-1.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 bg-white relative z-30">
        <div className="flex items-center gap-1.5 min-w-0">
          <h3
            data-testid="map-header-title"
            title={singleSelectedNode ? singleSelectedNode.title : 'Ordered Visit Map'}
            className="text-sm font-semibold text-slate-900 truncate"
          >
            {singleSelectedNode ? singleSelectedNode.title : 'Ordered Visit Map'}
          </h3>
          {isTransitionHighlight && activeTransition ? (
            <span
              data-testid="map-transition-badge"
              className="text-xs px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 font-medium shrink-0 truncate max-w-[180px]"
              title={`Transition: ${activeTransition.fromLabel} → ${activeTransition.toLabel}`}
            >
              {activeTransition.fromKey && activeTransition.toKey
                ? 'Transition · S → E'
                : activeTransition.fromKey
                  ? 'Transition · Start'
                  : 'Transition · End'}
            </span>
          ) : singleSelectedNode ? (
            singleSelectedNode.location &&
            singleSelectedNode.location !== singleSelectedNode.title && (
              <span
                title={singleSelectedNode.location}
                className="hidden sm:inline-block text-xs px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200 font-medium truncate max-w-[160px]"
              >
                {singleSelectedNode.location}
              </span>
            )
          ) : (
            <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-medium tabular-nums shrink-0">
              {orderedSelected.length} selected
            </span>
          )}
          {showLegDistances && (
            <span
              data-testid="route-total-distance"
              className="text-xs px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 border border-slate-200 font-medium tabular-nums shrink-0"
              title="Straight-line distance between consecutive stops"
            >
              Total {formatDistance(totalMeters, distanceUnit)} · {legMeters.length}{' '}
              {legMeters.length === 1 ? 'leg' : 'legs'}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 max-w-full">
          {showLegDistances && (
            <div
              className="inline-flex items-center rounded-md border border-slate-200 bg-slate-50 p-0.5 text-[11px]"
              role="group"
              aria-label="Distance unit"
            >
              {(
                [
                  { unit: 'metric', label: 'km', title: 'Kilometres / metres' },
                  { unit: 'imperial', label: 'mi', title: 'Miles / feet' },
                ] as const
              ).map((o) => (
                <button
                  key={o.unit}
                  type="button"
                  onClick={() => changeDistanceUnit(o.unit)}
                  title={o.title}
                  aria-pressed={distanceUnit === o.unit}
                  className={`px-2 py-0.5 rounded font-semibold cursor-pointer ${
                    distanceUnit === o.unit
                      ? 'bg-white text-slate-900 shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {o.label}
                </button>
              ))}
            </div>
          )}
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
        {/* Absolute fill: percentage height collapses to 0 when the pane has auto height (mobile stack). */}
        <div className="absolute inset-0">
          <div ref={mapContainerRef} className="w-full h-full" data-testid="leaflet-map" />
        </div>

        {/* Interactive Drawing / Erasing Pointer Capture Overlay (only mounted when Draw or Erase is active) */}
        {drawMode !== 'idle' && !readOnly && (
          <div
            ref={drawOverlayRef}
            data-testid="map-draw-overlay"
            onPointerDown={handleDrawOverlayPointerDown}
            onPointerMove={handleDrawOverlayPointerMove}
            onPointerUp={finishActiveStroke}
            onPointerCancel={finishActiveStroke}
            onLostPointerCapture={finishActiveStroke}
            className={`absolute inset-0 z-[15] touch-none ${
              drawMode === 'draw' ? 'cursor-crosshair' : 'cursor-cell'
            }`}
          />
        )}

        {/* Floating Top-Left Compact Day | 1 | 2 | 3 ... Selector (Multi-Day Highlight + Centering) */}
        {project.dates.length > 0 && (
          <div
            data-testid="map-day-bar"
            onWheel={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            className="absolute top-2.5 left-2.5 z-20 flex items-center bg-white/95 backdrop-blur-xs border border-slate-200 rounded-lg shadow-sm max-w-[calc(100%-58px)] overflow-hidden"
          >
            <div className="shrink-0 px-2 py-1 text-[11px] font-semibold text-slate-500 bg-slate-50/90 border-r border-slate-200 select-none">
              Day
            </div>
            <div
              ref={dayStripRef}
              className="relative flex items-center overflow-x-auto no-scrollbar px-0.5 py-0.5"
            >
              {project.dates.map((d, idx) => {
                const isActive = activeDateSet.has(d);
                return (
                  <React.Fragment key={d}>
                    {idx > 0 && (
                      <span className="h-3.5 w-px bg-slate-200 shrink-0 mx-0.5" aria-hidden="true" />
                    )}
                    <button
                      type="button"
                      data-day-btn={d}
                      data-active={isActive ? 'true' : 'false'}
                      aria-pressed={isActive}
                      onClick={(e) =>
                        handleSelectDayPath(d, e.shiftKey || e.metaKey || e.ctrlKey)
                      }
                      title={`Day ${idx + 1} (${d}) — click to view day, Shift+click to toggle multi-day`}
                      className={`min-w-[26px] h-6 px-1.5 rounded text-xs cursor-pointer shrink-0 tabular-nums transition-colors ${
                        isActive
                          ? isTransitionHighlight
                            ? 'bg-indigo-600 text-white font-bold shadow-2xs'
                            : 'bg-emerald-600 text-white font-bold shadow-2xs'
                          : 'text-slate-700 font-medium hover:bg-emerald-50 hover:text-emerald-700'
                      }`}
                    >
                      {idx + 1}
                    </button>
                  </React.Fragment>
                );
              })}
            </div>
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

        {/* Floating Bottom-Left Zoom Level & Snapshot Sync Status Badge */}
        <div className="absolute bottom-2.5 left-2.5 z-20 flex items-center gap-1.5 pointer-events-none">
          <span className="px-2 py-0.5 rounded bg-white/95 border border-slate-200 text-[11px] font-mono text-slate-700 shadow-xs">
            Zoom {zoomLevel}
          </span>
          {!readOnly && snapshotSyncStatus === 'error' && (
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onWheel={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={() => captureAndSyncSnapshot()}
              title="Map snapshot failed to sync to MCP — click to retry"
              className="pointer-events-auto px-2 py-0.5 rounded bg-rose-50 border border-rose-300 text-[11px] font-medium text-rose-700 hover:bg-rose-100 shadow-xs cursor-pointer"
            >
              MCP sync failed · Retry
            </button>
          )}
          {!readOnly && drawings.length > 0 && snapshotSyncStatus === 'syncing' && (
            <span
              role="status"
              aria-live="polite"
              className="px-2 py-0.5 rounded bg-blue-50/95 border border-blue-200 text-[11px] font-medium text-blue-700 shadow-xs"
            >
              Syncing to MCP…
            </span>
          )}
          {!readOnly && drawings.length > 0 && snapshotSyncStatus === 'synced' && (
            <span
              role="status"
              aria-live="polite"
              className="px-2 py-0.5 rounded bg-emerald-50/95 border border-emerald-200 text-[11px] font-medium text-emerald-700 shadow-xs"
            >
              Synced to MCP
            </span>
          )}
        </div>

        {/* Floating Bottom-Right Expandable Map Drawing Toolbox (No Pan button — Pan is default) */}
        {!readOnly && (
          <div
            onWheel={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            className="absolute bottom-7 right-2.5 z-20 max-w-[calc(100%-20px)] flex justify-end"
          >
            {!drawBoxExpanded ? (
              <button
                type="button"
                data-testid="map-draw-toggle-btn"
                onClick={() => {
                  setDrawBoxExpanded(true);
                  setDrawMode('draw');
                }}
                title="Draw on map to circle areas or sketch routes for your AI agent"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/95 backdrop-blur-xs border border-slate-200 shadow-sm text-xs font-semibold text-slate-700 hover:border-blue-500 hover:text-blue-700 cursor-pointer"
              >
                <Pencil className="w-3.5 h-3.5" />
                <span>Draw</span>
                {drawings.length > 0 && (
                  <span className="px-1.5 py-0.2 rounded-full bg-blue-100 text-blue-700 text-[10px] font-bold tabular-nums">
                    {drawings.length}
                  </span>
                )}
              </button>
            ) : (
              <div
                data-testid="map-draw-toolbox"
                className="inline-flex flex-wrap items-center justify-end gap-1 bg-white/95 backdrop-blur-xs border border-slate-200 rounded-lg p-1 shadow-md text-xs max-w-full"
              >
                <button
                  type="button"
                  data-testid="map-draw-btn"
                  aria-pressed={drawMode === 'draw'}
                  onClick={() => setDrawMode((m) => (m === 'draw' ? 'idle' : 'draw'))}
                  title={
                    drawMode === 'draw'
                      ? 'Drawing active — click again to return to pan'
                      : 'Draw freehand on map'
                  }
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md font-semibold cursor-pointer transition ${
                    drawMode === 'draw'
                      ? 'bg-blue-600 text-white shadow-2xs'
                      : 'text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  <Pencil className="w-3.5 h-3.5" />
                  <span>Draw</span>
                </button>

                <div className="inline-flex items-center gap-1 px-1 border-x border-slate-200">
                  {DRAW_COLORS.map((c) => {
                    const selected = drawColor === c.hex;
                    return (
                      <button
                        key={c.hex}
                        type="button"
                        aria-label={`Draw color ${c.label}`}
                        title={`Draw in ${c.label}`}
                        onClick={() => {
                          setDrawColor(c.hex);
                          setDrawMode('draw');
                        }}
                        style={{ backgroundColor: c.hex }}
                        className={`w-4 h-4 rounded-full cursor-pointer transition ${
                          selected
                            ? 'ring-2 ring-offset-1 ring-slate-800 scale-110'
                            : 'opacity-80 hover:opacity-100'
                        }`}
                      />
                    );
                  })}
                </div>

                <button
                  type="button"
                  data-testid="map-erase-btn"
                  aria-pressed={drawMode === 'erase'}
                  onClick={() => setDrawMode((m) => (m === 'erase' ? 'idle' : 'erase'))}
                  title={
                    drawMode === 'erase'
                      ? 'Erasing active — click again to return to pan'
                      : 'Erase strokes by dragging over them'
                  }
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md font-medium cursor-pointer transition ${
                    drawMode === 'erase'
                      ? 'bg-rose-600 text-white shadow-2xs'
                      : 'text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  <Eraser className="w-3.5 h-3.5" />
                  <span>Erase</span>
                </button>

                <button
                  type="button"
                  data-testid="map-clear-draw-btn"
                  disabled={drawings.length === 0}
                  onClick={() => setDrawings([])}
                  title="Clear all drawings"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md font-medium text-slate-600 hover:text-rose-600 hover:bg-rose-50 disabled:opacity-40 cursor-pointer transition"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Clear</span>
                </button>

                <button
                  type="button"
                  data-testid="map-draw-fold-btn"
                  aria-label="Fold drawing tools"
                  title="Fold drawing tools (returns to pan)"
                  onClick={() => {
                    setDrawMode('idle');
                    setDrawBoxExpanded(false);
                  }}
                  className="p-1 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        )}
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
              Shift/Cmd+Click stops, click a transition, or use Draw to sketch areas for AI.
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1">
              {orderedSelected.map((node, idx) => (
                <React.Fragment key={`${node.key}_${idx}`}>
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-slate-50 border border-slate-200 text-slate-800">
                    {singleSelectedNode ? (
                      <span
                        className={`w-2.5 h-2.5 rounded-full shrink-0 ml-0.5 ${
                          node.type === 'block' ? 'bg-emerald-600' : 'bg-rose-600'
                        }`}
                      />
                    ) : (
                      <span
                        className={`w-4 h-4 rounded-full text-[11px] font-bold text-white inline-flex items-center justify-center ${
                          isTransitionHighlight
                            ? 'bg-indigo-600'
                            : node.type === 'block'
                              ? 'bg-emerald-600'
                              : 'bg-rose-600'
                        }`}
                      >
                        {isTransitionHighlight
                          ? getTransitionPinRole(idx + 1, node.key)
                          : idx + 1}
                      </span>
                    )}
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
