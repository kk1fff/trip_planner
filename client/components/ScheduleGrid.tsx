import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  BedDouble,
  Car,
  Footprints,
  MapPin,
  Moon,
  Plus,
  TrainFront,
  Bike,
  X,
  AlertTriangle,
} from 'lucide-react';
import type {
  BlockCategory,
  DayHotel,
  HotelSlot,
  HotelTzPolicy,
  Project,
  TravelMode,
  TripBlock,
  VersionDiff,
} from '../../shared/types';
import {
  addDaysIso,
  formatMinutes,
  formatNiceDate,
  parseTimeToMinutes,
  getTimezoneShortName,
  getTimezoneOffsetMinutes,
  projectBlockSegments,
  projectHotel,
  resolveTransitionEndpoints,
  utcMsToZonedParts,
  zonedLocalToUtcMs,
  type ProjectedBlockSegment,
} from '../../shared/timezone';

export type EditorTarget =
  | { type: 'block'; id: string }
  | { type: 'hotel'; id: string }
  | { type: 'new-hotel'; slot: HotelSlot; localDate: string }
  | { type: 'new-block'; kind: 'activity' | 'transition'; dateStr: string; startMin: number }
  | null;

interface ScheduleGridProps {
  project: Project;
  blocks: TripBlock[];
  hotels: DayHotel[];
  displayTimezone: string;
  hotelTzPolicy: HotelTzPolicy;
  selectedNodes: string[];
  editorTarget: EditorTarget;
  multiSelectMode: boolean;
  zoomPct?: number;
  readOnly?: boolean;
  /** Draft mode: selection still works, but moving/resizing/deleting/adding is disabled. */
  locked?: boolean;
  /** Id of an unsaved draft block, rendered with a striped dashed style. */
  draftBlockId?: string | null;
  previewDiff?: VersionDiff | null;
  onChangeZoomPct?: (nextPct: number) => void;
  onSelectBlock: (block: TripBlock, additive: boolean) => void;
  onDoubleClickBlock?: (block: TripBlock) => void;
  onSelectHotel: (hotel: DayHotel, additive: boolean) => void;
  onDoubleClickHotel?: (hotel: DayHotel) => void;
  onAddHotelClick: (slot: HotelSlot, localDate: string) => void;
  onEmptySlotClick: (dateStr: string, hour: number) => void;
  onMoveBlock: (blockId: string, newStartUtc: number, newEndUtc: number) => void;
  onResizeBlock?: (blockId: string, newStartUtc: number, newEndUtc: number) => void;
  onDeleteBlock: (blockId: string) => void;
  onDeleteDate: (dateStr: string) => void;
}


const BLOCK_INSET_PX = 6;
const LANE_GAP_PX = 3;
const CHIP_H = 15;
const CHIP_RESERVE_PX = 64;
/** Blocks shorter than this can't fit their text; they collapse to a strip + duration chip. */
const COMPACT_BLOCK_PX = 24;

const CHIP_TONE: Record<string, { strip: string; bar: string; chip: string }> = {
  transition: { strip: 'bg-indigo-500/15 border-indigo-400', bar: 'bg-indigo-600', chip: 'bg-indigo-100 border-indigo-300 text-indigo-900' },
  sightseeing: { strip: 'bg-blue-500/15 border-blue-500', bar: 'bg-blue-600', chip: 'bg-blue-100 border-blue-300 text-blue-900' },
  food: { strip: 'bg-amber-500/15 border-amber-500', bar: 'bg-amber-600', chip: 'bg-amber-100 border-amber-300 text-amber-900' },
  activity: { strip: 'bg-violet-500/15 border-violet-500', bar: 'bg-violet-600', chip: 'bg-violet-100 border-violet-300 text-violet-900' },
  hotel: { strip: 'bg-rose-500/15 border-rose-500', bar: 'bg-rose-600', chip: 'bg-rose-100 border-rose-300 text-rose-900' },
  other: { strip: 'bg-slate-500/15 border-slate-400', bar: 'bg-slate-500', chip: 'bg-slate-100 border-slate-300 text-slate-800' },
};

function formatChipDuration(mins: number): string {
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

interface LaneInfo {
  lane: number;
  lanes: number;
  overlaps: number;
}

/** Side-by-side lane layout for time-overlapping segments of one day column. */
function computeLanes(
  segs: Array<{ block: { id: string }; part: string; dateStr: string; startMin: number; endMin: number }>
): { info: Map<string, LaneInfo>; bands: Array<{ top: number; bottom: number }> } {
  const items = segs.map((s) => ({
    key: `${s.block.id}_${s.part}_${s.dateStr}`,
    start: s.startMin,
    end: s.endMin,
    visEnd: s.endMin,
  }));
  items.sort((a, b) => a.start - b.start || b.visEnd - a.visEnd);
  const info = new Map<string, LaneInfo>();
  const bands: Array<{ top: number; bottom: number }> = [];
  let cluster: typeof items = [];
  let clusterEnd = -Infinity;
  const flush = () => {
    if (cluster.length === 0) return;
    const laneEnds: number[] = [];
    const laneOf = new Map<string, number>();
    for (const it of cluster) {
      let l = laneEnds.findIndex((e) => e <= it.start);
      if (l === -1) {
        l = laneEnds.length;
        laneEnds.push(it.visEnd);
      } else laneEnds[l] = it.visEnd;
      laneOf.set(it.key, l);
    }
    for (const it of cluster) {
      let overlaps = 0;
      for (const o of cluster) {
        if (o === it) continue;
        const lo = Math.max(it.start, o.start);
        const hi = Math.min(it.end, o.end);
        if (hi > lo) {
          overlaps++;
          if (it.start <= o.start && !(it.start === o.start && it.key > o.key)) bands.push({ top: lo, bottom: hi });
        }
      }
      info.set(it.key, { lane: laneOf.get(it.key)!, lanes: laneEnds.length, overlaps });
    }
    cluster = [];
    clusterEnd = -Infinity;
  };
  for (const it of items) {
    if (cluster.length && it.start >= clusterEnd) flush();
    cluster.push(it);
    clusterEnd = Math.max(clusterEnd, it.visEnd);
  }
  flush();
  return { info, bands };
}

function laneStyle(li: LaneInfo | undefined, reservePx = 0): React.CSSProperties {
  const lanes = li?.lanes ?? 1;
  const lane = li?.lane ?? 0;
  const inset = BLOCK_INSET_PX;
  const gap = LANE_GAP_PX;
  const avail = `(100% - ${inset * 2}px - ${reservePx}px - ${(lanes - 1) * gap}px)`;
  const width = `calc(${avail} / ${lanes})`;
  const left = `calc(${inset}px + ${lane} * (${avail} / ${lanes} + ${gap}px))`;
  return { ['--lane-left' as string]: left, ['--lane-width' as string]: width } as React.CSSProperties;
}

const START_HOUR = 0;
const END_HOUR = 24;
const TOTAL_HOURS = END_HOUR - START_HOUR;
const BASE_ROW_HEIGHT = 60;
const DAY_COL_WIDTH = 236;
const TIME_COL_WIDTH = 68;
const SNAP_MINUTES = 15;
const MIN_BLOCK_DURATION_MS = SNAP_MINUTES * 60_000;
const DRAG_THRESHOLD_PX = 6;
// Touch: a block only picks up after a deliberate hold, so a swipe over it scrolls the grid.
const LONG_PRESS_MS = 350;
const TOUCH_SLOP_PX = 12;

// Pointer-only tight adaptive edge auto-scroll constants
const MAX_EDGE_ZONE_PX = 34;
const SLOW_MIN_PX = 1.2;
const SLOW_MAX_PX = 6.5;
const FAST_MAX_PX = 24;

const CATEGORY_BORDER: Record<BlockCategory, string> = {
  sightseeing: 'border-l-blue-500',
  food: 'border-l-amber-500',
  activity: 'border-l-violet-500',
  hotel: 'border-l-rose-500',
  other: 'border-l-slate-400',
};

function ModeIcon({ mode }: { mode: TravelMode }) {
  switch (mode) {
    case 'walking':
      return <Footprints className="w-3.5 h-3.5 text-indigo-600 shrink-0" />;
    case 'driving':
      return <Car className="w-3.5 h-3.5 text-indigo-600 shrink-0" />;
    case 'bicycling':
      return <Bike className="w-3.5 h-3.5 text-indigo-600 shrink-0" />;
    default:
      return <TrainFront className="w-3.5 h-3.5 text-indigo-600 shrink-0" />;
  }
}

function formatShortMonthDay(isoDate: string): string {
  const nice = formatNiceDate(isoDate);
  const commaIdx = nice.indexOf(', ');
  return commaIdx >= 0 ? nice.slice(commaIdx + 2) : nice;
}

function getAdaptiveEdgeZone(visibleSize: number): number {
  const minCalmZone = Math.min(visibleSize * 0.8, Math.max(visibleSize * 0.72, 220));
  const maxAllowedEdge = Math.max(12, Math.floor((visibleSize - minCalmZone) / 2));
  return Math.min(MAX_EDGE_ZONE_PX, maxAllowedEdge);
}

function computeEdgeSpeed(distInside: number, edgeZone: number): number {
  if (distInside >= edgeZone) return 0;
  if (distInside > 0) {
    const t = 1 - distInside / edgeZone;
    return SLOW_MIN_PX + t * t * (SLOW_MAX_PX - SLOW_MIN_PX);
  }
  const overshoot = Math.min(120, -distInside);
  const t = overshoot / 120;
  return SLOW_MAX_PX + t * (FAST_MAX_PX - SLOW_MAX_PX);
}

function formatDurationShort(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

type DragMode = 'move' | 'resize-start' | 'resize-end';

interface ActiveDragState {
  mode: DragMode;
  blockId: string;
  block: TripBlock;
  durationMin: number;
  deltaMin: number;
  targetStartUtc: number;
  targetEndUtc: number;
  ghostWidth: number;
}

interface DragSession {
  mode: DragMode;
  pointerId: number;
  block: TripBlock;
  anchorDateStr: string;
  durationMs: number;
  durationMin: number;
  grabOffsetMin: number;
  pointerOffsetX: number;
  ghostWidth: number;
  downX: number;
  downY: number;
  lastX: number;
  lastY: number;
  additive: boolean;
  activated: boolean;
  targetStartUtc: number;
  targetEndUtc: number;
  touch: boolean;
  armed: boolean;
  holdTimer: number | null;
}

export const ScheduleGrid: React.FC<ScheduleGridProps> = ({
  project,
  blocks,
  hotels,
  displayTimezone,
  hotelTzPolicy,
  selectedNodes,
  editorTarget,
  multiSelectMode,
  zoomPct = 90,
  readOnly = false,
  locked = false,
  draftBlockId = null,
  previewDiff = null,
  onChangeZoomPct,
  onSelectBlock,
  onDoubleClickBlock,
  onSelectHotel,
  onDoubleClickHotel,
  onAddHotelClick,
  onEmptySlotClick,
  onMoveBlock,
  onResizeBlock,
  onDeleteBlock,
  onDeleteDate,
}) => {
  const rowHeight = Math.round((BASE_ROW_HEIGHT * zoomPct) / 100);
  const showQuarterLabels = rowHeight >= 80;
  const showHalfLabels = rowHeight >= 48;

  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const stickyHeaderRef = useRef<HTMLDivElement | null>(null);
  const gridBodyRef = useRef<HTMLDivElement | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const glowTopRef = useRef<HTMLDivElement | null>(null);
  const glowBottomRef = useRef<HTMLDivElement | null>(null);
  const glowLeftRef = useRef<HTMLDivElement | null>(null);
  const glowRightRef = useRef<HTMLDivElement | null>(null);

  const [activeDrag, setActiveDrag] = useState<ActiveDragState | null>(null);
  const [stickyHeaderHeight, setStickyHeaderHeight] = useState(54);
  const [pendingEmptySlot, setPendingEmptySlot] = useState<{
    dateStr: string;
    hour: number;
  } | null>(null);

  const [hover, setHover] = useState<{ blockId: string; rect: DOMRect } | null>(null);
  const hoverPanelRef = useRef<HTMLDivElement | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const cancelHoverClose = () => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  };
  // Grace period so the pointer can travel from the block onto the card without closing it.
  const scheduleHoverClose = (blockId?: string) => {
    cancelHoverClose();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setHover((h) => (!blockId || h?.blockId === blockId ? null : h));
    }, 180);
  };
  useEffect(() => cancelHoverClose, []);
  const hoverHandlers = (blockId: string) => ({
    onPointerEnter: (e: React.PointerEvent<HTMLElement>) => {
      if (e.pointerType !== 'mouse' || e.buttons !== 0) return;
      cancelHoverClose();
      setHover({ blockId, rect: e.currentTarget.getBoundingClientRect() });
    },
    onPointerLeave: () => scheduleHoverClose(blockId),
    onPointerDownCapture: () => {
      cancelHoverClose();
      setHover(null);
    },
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      if (e.target !== e.currentTarget) return;
      cancelHoverClose();
      setHover({ blockId, rect: e.currentTarget.getBoundingClientRect() });
    },
    onBlur: () => setHover((h) => (h?.blockId === blockId ? null : h)),
    tabIndex: 0,
  });

  const dragSessionRef = useRef<DragSession | null>(null);
  const [armedBlockId, setArmedBlockId] = useState<string | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const prevRowHeightRef = useRef<number>(rowHeight);
  const initialScrolledProjectRef = useRef<string | null>(null);

  // Latest prop refs so window pointer listeners & RAF never read stale closures
  const rowHeightRef = useRef(rowHeight);
  rowHeightRef.current = rowHeight;
  const displayTzRef = useRef(displayTimezone);
  displayTzRef.current = displayTimezone;
  const onSelectBlockRef = useRef(onSelectBlock);
  onSelectBlockRef.current = onSelectBlock;
  const onMoveBlockRef = useRef(onMoveBlock);
  onMoveBlockRef.current = onMoveBlock;
  const onResizeBlockRef = useRef(onResizeBlock);
  onResizeBlockRef.current = onResizeBlock;
  const onChangeZoomPctRef = useRef(onChangeZoomPct);
  onChangeZoomPctRef.current = onChangeZoomPct;
  const zoomPctRef = useRef(zoomPct);
  zoomPctRef.current = zoomPct;

  useEffect(() => {
    if (activeDrag) setHover(null);
  }, [activeDrag]);
  useEffect(() => {
    if (!hover) return;
    const clear = () => setHover(null);
    // Scrolling inside the card itself must not dismiss it.
    const clearOutside = (e: Event) => {
      if (hoverPanelRef.current && e.target instanceof Node && hoverPanelRef.current.contains(e.target)) return;
      setHover(null);
    };
    const el = gridBodyRef.current;
    el?.addEventListener('scroll', clear, { passive: true });
    window.addEventListener('scroll', clearOutside, true);
    window.addEventListener('resize', clear);
    return () => {
      window.removeEventListener('resize', clear);
      el?.removeEventListener('scroll', clear);
      window.removeEventListener('scroll', clearOutside, true);
    };
  }, [hover]);

  const dispShort = useMemo(() => {
    const refMs = blocks[0]?.startUtc ?? Date.now();
    return getTimezoneShortName(displayTimezone, refMs);
  }, [displayTimezone, blocks]);

  const { blockDiffStatus, hotelDiffStatus, removedBlocks } = useMemo(() => {
    const bMap = new Map<string, 'added' | 'modified'>();
    const hMap = new Map<string, 'added' | 'modified'>();
    const removed: TripBlock[] = [];
    if (previewDiff) {
      for (const bd of previewDiff.blocks) {
        if (bd.status === 'removed' && bd.beforeBlock) {
          removed.push(bd.beforeBlock);
        } else if (bd.status === 'added' || bd.status === 'modified') {
          bMap.set(bd.id, bd.status);
        }
      }
      for (const hd of previewDiff.hotels) {
        if (hd.status === 'added' || hd.status === 'modified') {
          hMap.set(hd.id, hd.status);
        }
      }
    }
    return { blockDiffStatus: bMap, hotelDiffStatus: hMap, removedBlocks: removed };
  }, [previewDiff]);

  const {
    dates,
    segmentsByDate,
    removedSegmentsByDate,
    startHotelsByDate,
    endHotelsByDate,
    earliestStartMin,
  } = useMemo(() => {
    const dateSet = new Set<string>(project.dates);
    const allSegs = blocks.flatMap((b) => projectBlockSegments(b, displayTimezone));
    const remSegs = removedBlocks.flatMap((b) => projectBlockSegments(b, displayTimezone));
    for (const seg of allSegs) {
      dateSet.add(seg.dateStr);
    }
    for (const seg of remSegs) {
      dateSet.add(seg.dateStr);
    }

    const projectedHotels = hotels.map((h) => projectHotel(h, displayTimezone, hotelTzPolicy));
    for (const ph of projectedHotels) {
      dateSet.add(ph.displayDate);
    }

    const sortedDates = Array.from(dateSet).sort();
    const segMap = new Map<string, ProjectedBlockSegment[]>(sortedDates.map((d) => [d, []]));
    const remMap = new Map<string, ProjectedBlockSegment[]>(sortedDates.map((d) => [d, []]));

    let earliest: number | null = null;
    for (const seg of allSegs) {
      segMap.get(seg.dateStr)?.push(seg);
      if (seg.part === 'single' || seg.part === 'start') {
        if (earliest === null || seg.startMin < earliest) earliest = seg.startMin;
      }
    }
    for (const seg of remSegs) {
      remMap.get(seg.dateStr)?.push(seg);
    }
    for (const list of segMap.values()) {
      list.sort((a, b) => a.startMin - b.startMin);
    }
    for (const list of remMap.values()) {
      list.sort((a, b) => a.startMin - b.startMin);
    }

    const startMap = new Map<string, typeof projectedHotels>(sortedDates.map((d) => [d, []]));
    const endMap = new Map<string, typeof projectedHotels>(sortedDates.map((d) => [d, []]));

    for (const ph of projectedHotels) {
      if (ph.hotel.slot === 'start') {
        startMap.get(ph.displayDate)?.push(ph);
      } else {
        endMap.get(ph.displayDate)?.push(ph);
      }
    }

    return {
      dates: sortedDates,
      segmentsByDate: segMap,
      removedSegmentsByDate: remMap,
      startHotelsByDate: startMap,
      endHotelsByDate: endMap,
      earliestStartMin: earliest,
    };
  }, [project.dates, blocks, removedBlocks, hotels, displayTimezone, hotelTzPolicy]);

  // Minutes of each day that fall inside hotel time: before the start hotel's departure and
  // after the end hotel's arrival. Hotels without a time (flexible) shade nothing.
  const hotelShadeByDate = useMemo(() => {
    const map = new Map<string, { untilMin?: number; fromMin?: number }>();
    for (const h of hotels) {
      if (!h.localTime) continue;
      // Mirror projectHotel: follow-tz places the hotel by its instant in the display zone,
      // otherwise it stays pinned to its own local date/time.
      let dateStr = h.localDate;
      let minutes = parseTimeToMinutes(h.localTime);
      if (hotelTzPolicy === 'follow-tz' && h.instantUtc !== null) {
        const p = utcMsToZonedParts(h.instantUtc, displayTimezone);
        dateStr = p.dateStr;
        minutes = p.minutes;
      }
      if (!Number.isFinite(minutes)) continue;
      const cur = map.get(dateStr) ?? {};
      if (h.slot === 'start') cur.untilMin = Math.max(cur.untilMin ?? 0, minutes);
      else cur.fromMin = Math.min(cur.fromMin ?? 1440, minutes);
      map.set(dateStr, cur);
    }
    return map;
  }, [hotels, displayTimezone, hotelTzPolicy]);

  const datesRef = useRef(dates);
  datesRef.current = dates;

  const totalWidth = TIME_COL_WIDTH + dates.length * DAY_COL_WIDTH;
  const gridTemplateColumns = `${TIME_COL_WIDTH}px repeat(${dates.length}, ${DAY_COL_WIDTH}px)`;

  const hours = useMemo(
    () => Array.from({ length: TOTAL_HOURS }, (_, i) => START_HOUR + i),
    []
  );

  // Measure sticky header height for accurate top edge-glow & auto-scroll offset
  useLayoutEffect(() => {
    const hdr = stickyHeaderRef.current;
    if (hdr) {
      setStickyHeaderHeight(hdr.offsetHeight || 54);
    }
  }, [dates.length]);

  // Initial scroll to morning / earliest block when switching projects so 00:00–24:00 starts at a useful view
  useEffect(() => {
    if (initialScrolledProjectRef.current === project.id) return;
    const wrap = scrollWrapRef.current;
    const body = gridBodyRef.current;
    if (!wrap || !body) return;
    initialScrolledProjectRef.current = project.id;

    const focusHour =
      earliestStartMin !== null
        ? Math.max(0, Math.min(8.5, Math.floor(earliestStartMin / 60) - 0.5))
        : 7.5;
    const bodyOffsetTop = body.offsetTop;
    wrap.scrollTop = Math.max(0, Math.round(bodyOffsetTop + focusHour * rowHeightRef.current - 60));
  }, [project.id, earliestStartMin]);

  // Preserve vertical center time when zooming vertically
  useLayoutEffect(() => {
    const oldRowH = prevRowHeightRef.current;
    if (oldRowH === rowHeight) return;
    prevRowHeightRef.current = rowHeight;

    const wrap = scrollWrapRef.current;
    const body = gridBodyRef.current;
    if (!wrap || !body || oldRowH <= 0) return;

    const bodyTop = body.offsetTop;
    const centerPxInGrid = wrap.scrollTop + wrap.clientHeight / 2 - bodyTop;
    const centerHourRatio = centerPxInGrid / (oldRowH * TOTAL_HOURS);
    const nextScrollTop = bodyTop + centerHourRatio * (rowHeight * TOTAL_HOURS) - wrap.clientHeight / 2;
    wrap.scrollTop = Math.max(0, nextScrollTop);
  }, [rowHeight]);

  // Ctrl/Cmd + Wheel vertical zoom over schedule container
  useEffect(() => {
    const wrap = scrollWrapRef.current;
    if (!wrap) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !onChangeZoomPctRef.current) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 10 : -10;
      onChangeZoomPctRef.current(zoomPctRef.current + delta);
    };
    wrap.addEventListener('wheel', onWheel, { passive: false });
    return () => wrap.removeEventListener('wheel', onWheel);
  }, []);

  const setEdgeGlows = useCallback((vx: number, vy: number) => {
    glowTopRef.current?.classList.toggle('active', vy < -0.5);
    glowBottomRef.current?.classList.toggle('active', vy > 0.5);
    glowLeftRef.current?.classList.toggle('active', vx < -0.5);
    glowRightRef.current?.classList.toggle('active', vx > 0.5);
  }, []);

  const stopAutoScroll = useCallback(() => {
    if (autoScrollRafRef.current !== null) {
      cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
    setEdgeGlows(0, 0);
  }, [setEdgeGlows]);

  const updateDragPosition = useCallback((clientX: number, clientY: number) => {
    const session = dragSessionRef.current;
    const wrap = scrollWrapRef.current;
    const gridBody = gridBodyRef.current;
    const curDates = datesRef.current;
    if (!session || !session.activated || !wrap || !gridBody || curDates.length === 0) return;

    const rowH = rowHeightRef.current;
    const tz = displayTzRef.current;

    // Update floating ghost smoothly without React re-render (move mode only)
    if (session.mode === 'move' && ghostRef.current) {
      ghostRef.current.style.left = `${clientX - Math.min(80, session.pointerOffsetX)}px`;
      ghostRef.current.style.top = `${clientY - 18}px`;
    }

    // Determine day column under pointer (explicit first/last bounds + nearest-column fallback)
    const wrapRect = wrap.getBoundingClientRect();
    const clampedX = Math.max(
      wrapRect.left + TIME_COL_WIDTH + 4,
      Math.min(wrapRect.right - 4, clientX)
    );
    const cols = Array.from(gridBody.querySelectorAll<HTMLElement>('[data-day-date]'));
    let pointerDateStr = curDates[0];
    if (cols.length > 0) {
      const firstRect = cols[0].getBoundingClientRect();
      const lastRect = cols[cols.length - 1].getBoundingClientRect();
      if (clampedX <= firstRect.left) {
        pointerDateStr = cols[0].dataset.dayDate ?? curDates[0];
      } else if (clampedX >= lastRect.right) {
        pointerDateStr = cols[cols.length - 1].dataset.dayDate ?? curDates[curDates.length - 1];
      } else {
        let bestDist = Infinity;
        for (const col of cols) {
          const r = col.getBoundingClientRect();
          if (clampedX >= r.left && clampedX <= r.right && col.dataset.dayDate) {
            pointerDateStr = col.dataset.dayDate;
            break;
          }
          const dist = Math.abs(clampedX - (r.left + r.right) / 2);
          if (dist < bestDist && col.dataset.dayDate) {
            bestDist = dist;
            pointerDateStr = col.dataset.dayDate;
          }
        }
      }
    }

    const bodyRect = gridBody.getBoundingClientRect();
    const pointerMinInDay = ((clientY - bodyRect.top) / rowH) * 60;
    const firstDate = curDates[0];
    const lastDate = curDates[curDates.length - 1];

    let nextStartUtc = session.targetStartUtc;
    let nextEndUtc = session.targetEndUtc;

    if (session.mode === 'move') {
      const rawStartMin = pointerMinInDay - session.grabOffsetMin;
      const snappedMin = Math.round(rawStartMin / SNAP_MINUTES) * SNAP_MINUTES;
      const dayDelta = Math.floor(snappedMin / 1440);
      let minInDay = snappedMin - dayDelta * 1440;
      let targetDateStr = dayDelta === 0 ? pointerDateStr : addDaysIso(pointerDateStr, dayDelta);

      if (targetDateStr < firstDate) {
        targetDateStr = firstDate;
        minInDay = 0;
      } else if (targetDateStr > lastDate) {
        targetDateStr = lastDate;
        minInDay = 23 * 60 + 45;
      }

      nextStartUtc = zonedLocalToUtcMs(targetDateStr, minInDay, tz);
      nextEndUtc = nextStartUtc + session.durationMs;
    } else {
      // Anchor vertical edge resize to the resized segment's date column (supports cross-midnight vertical drag via dayDelta without horizontal jumps!)
      const snappedMin = Math.round(pointerMinInDay / SNAP_MINUTES) * SNAP_MINUTES;
      const dayDelta = Math.floor(snappedMin / 1440);
      const minInDay = snappedMin - dayDelta * 1440;
      const targetDateStr =
        dayDelta === 0 ? session.anchorDateStr : addDaysIso(session.anchorDateStr, dayDelta);
      const pointerUtc = zonedLocalToUtcMs(targetDateStr, minInDay, tz);
      const minAllowedUtc = zonedLocalToUtcMs(firstDate, 0, tz);
      const maxAllowedUtc = zonedLocalToUtcMs(addDaysIso(lastDate, 1), 0, tz);

      if (session.mode === 'resize-start') {
        nextStartUtc = Math.max(
          minAllowedUtc,
          Math.min(pointerUtc, session.block.endUtc - MIN_BLOCK_DURATION_MS)
        );
        nextEndUtc = session.block.endUtc;
      } else {
        nextStartUtc = session.block.startUtc;
        nextEndUtc = Math.min(
          maxAllowedUtc,
          Math.max(pointerUtc, session.block.startUtc + MIN_BLOCK_DURATION_MS)
        );
      }
    }

    if (nextStartUtc !== session.targetStartUtc || nextEndUtc !== session.targetEndUtc) {
      session.targetStartUtc = nextStartUtc;
      session.targetEndUtc = nextEndUtc;
      const nextDurationMin = Math.max(1, Math.round((nextEndUtc - nextStartUtc) / 60000));
      setActiveDrag({
        mode: session.mode,
        blockId: session.block.id,
        block: session.block,
        durationMin: nextDurationMin,
        deltaMin: nextDurationMin - session.durationMin,
        targetStartUtc: nextStartUtc,
        targetEndUtc: nextEndUtc,
        ghostWidth: session.ghostWidth,
      });
    }
  }, []);

  const autoScrollStep = useCallback(() => {
    const session = dragSessionRef.current;
    const wrap = scrollWrapRef.current;
    if (!session || !session.activated || !wrap) {
      stopAutoScroll();
      return;
    }

    const rect = wrap.getBoundingClientRect();
    const hdrRect = stickyHeaderRef.current?.getBoundingClientRect();
    const effectiveTop = hdrRect ? Math.max(rect.top, hdrRect.bottom) : rect.top + 54;
    const effectiveBottom = rect.bottom;
    const effectiveLeft = rect.left + TIME_COL_WIDTH;
    const effectiveRight = rect.right;

    const vEdgeZone = getAdaptiveEdgeZone(Math.max(40, effectiveBottom - effectiveTop));
    const hEdgeZone = getAdaptiveEdgeZone(Math.max(40, effectiveRight - effectiveLeft));

    const x = session.lastX;
    const y = session.lastY;

    let vy = 0;
    const distTop = y - effectiveTop;
    const distBottom = effectiveBottom - y;
    if (distTop < vEdgeZone && wrap.scrollTop > 0) {
      vy = -computeEdgeSpeed(distTop, vEdgeZone);
    } else if (distBottom < vEdgeZone && wrap.scrollTop < wrap.scrollHeight - wrap.clientHeight) {
      vy = computeEdgeSpeed(distBottom, vEdgeZone);
    }

    let vx = 0;
    if (session.mode === 'move') {
      const distLeft = x - effectiveLeft;
      const distRight = effectiveRight - x;
      if (distLeft < hEdgeZone && wrap.scrollLeft > 0) {
        vx = -computeEdgeSpeed(distLeft, hEdgeZone);
      } else if (distRight < hEdgeZone && wrap.scrollLeft < wrap.scrollWidth - wrap.clientWidth) {
        vx = computeEdgeSpeed(distRight, hEdgeZone);
      }
    }

    setEdgeGlows(vx, vy);
    if (vx !== 0 || vy !== 0) {
      const prevLeft = wrap.scrollLeft;
      const prevTop = wrap.scrollTop;
      wrap.scrollLeft += vx;
      wrap.scrollTop += vy;
      if (wrap.scrollLeft !== prevLeft || wrap.scrollTop !== prevTop) {
        updateDragPosition(x, y);
      }
    }

    autoScrollRafRef.current = requestAnimationFrame(autoScrollStep);
  }, [setEdgeGlows, stopAutoScroll, updateDragPosition]);

  const cancelDrag = useCallback(() => {
    stopAutoScroll();
    const held = dragSessionRef.current?.holdTimer;
    if (held != null) window.clearTimeout(held);
    setArmedBlockId(null);
    dragSessionRef.current = null;
    document.body.style.cursor = '';
    setActiveDrag(null);
  }, [stopAutoScroll]);

  // Cancel active drag and clear pending empty slot if entering read-only preview mode or switching projects
  useEffect(() => {
    if (readOnly) {
      if (dragSessionRef.current) cancelDrag();
      setPendingEmptySlot(null);
    }
  }, [readOnly, cancelDrag]);

  useEffect(() => {
    setPendingEmptySlot(null);
  }, [project.id, displayTimezone]);

  useEffect(() => {
    if (pendingEmptySlot && !dates.includes(pendingEmptySlot.dateStr)) {
      setPendingEmptySlot(null);
    }
  }, [dates, pendingEmptySlot]);

  useEffect(() => {
    if (!pendingEmptySlot) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPendingEmptySlot(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingEmptySlot]);

  const lockedRef = useRef(locked);
  lockedRef.current = locked;

  // Global pointer, blur & Escape listeners for pointer-based block dragging
  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || e.pointerId !== session.pointerId) return;
      session.lastX = e.clientX;
      session.lastY = e.clientY;

      if (!session.activated) {
        const dist = Math.hypot(e.clientX - session.downX, e.clientY - session.downY);
        if (session.touch && !session.armed) {
          // Moved before the hold finished: this is a scroll, not a drag.
          if (dist > TOUCH_SLOP_PX) cancelDrag();
          return;
        }
        if (!session.touch && dist < DRAG_THRESHOLD_PX) return;
        if (lockedRef.current) return;
        session.activated = true;
        document.body.style.cursor = session.mode === 'move' ? 'grabbing' : 'ns-resize';
        setActiveDrag({
          mode: session.mode,
          blockId: session.block.id,
          block: session.block,
          durationMin: session.durationMin,
          deltaMin: 0,
          targetStartUtc: session.targetStartUtc,
          targetEndUtc: session.targetEndUtc,
          ghostWidth: session.ghostWidth,
        });
        stopAutoScroll();
        autoScrollRafRef.current = requestAnimationFrame(autoScrollStep);
      }

      updateDragPosition(e.clientX, e.clientY);
    };

    const onPointerUp = (e: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || e.pointerId !== session.pointerId) return;
      stopAutoScroll();
      if (session.holdTimer != null) window.clearTimeout(session.holdTimer);
      setArmedBlockId(null);
      dragSessionRef.current = null;
      document.body.style.cursor = '';
      setActiveDrag(null);

      if (!session.activated) {
        if (session.mode === 'move') {
          // Short click -> select block normally
          onSelectBlockRef.current(session.block, session.additive);
        }
        return;
      }

      if (
        session.targetStartUtc !== session.block.startUtc ||
        session.targetEndUtc !== session.block.endUtc
      ) {
        if (session.mode === 'move') {
          onMoveBlockRef.current(session.block.id, session.targetStartUtc, session.targetEndUtc);
        } else {
          (onResizeBlockRef.current ?? onMoveBlockRef.current)(
            session.block.id,
            session.targetStartUtc,
            session.targetEndUtc
          );
        }
      }
    };

    const onPointerCancel = (e: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || e.pointerId !== session.pointerId) return;
      cancelDrag();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && dragSessionRef.current) {
        cancelDrag();
      }
    };

    // Once a touch drag is armed, stop the browser from also scrolling the grid.
    const onTouchMove = (e: TouchEvent) => {
      if (dragSessionRef.current?.armed && e.cancelable) e.preventDefault();
    };

    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('blur', cancelDrag);
    window.addEventListener('keydown', onKeyDown);

    return () => {
      const held = dragSessionRef.current?.holdTimer;
      if (held != null) window.clearTimeout(held);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('blur', cancelDrag);
      window.removeEventListener('keydown', onKeyDown);
      stopAutoScroll();
      document.body.style.cursor = '';
    };
  }, [autoScrollStep, cancelDrag, stopAutoScroll, updateDragPosition]);

  // Position newly-mounted ghost immediately on activation
  useLayoutEffect(() => {
    const session = dragSessionRef.current;
    if (activeDrag && session && ghostRef.current) {
      ghostRef.current.style.left = `${session.lastX - Math.min(80, session.pointerOffsetX)}px`;
      ghostRef.current.style.top = `${session.lastY - 18}px`;
    }
  }, [activeDrag]);

  // Touch only: after a still hold, mark the drag as armed (lifted) so the next move drags.
  const armTouchHold = (blockId: string) => {
    const session = dragSessionRef.current;
    if (!session) return;
    session.holdTimer = window.setTimeout(() => {
      const cur = dragSessionRef.current;
      if (!cur || cur !== session || lockedRef.current) return;
      cur.armed = true;
      cur.holdTimer = null;
      setArmedBlockId(blockId);
      navigator.vibrate?.(12);
    }, LONG_PRESS_MS);
  };

  const handleSegmentPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    seg: ProjectedBlockSegment
  ) => {
    if (readOnly || e.button !== 0 || dragSessionRef.current) return;
    if ((e.target as HTMLElement).closest('button, [data-resize-handle]')) return;

    // Pen on a coarse-pointer device pans like a finger, so it takes the hold path too.
    const isTouch = e.pointerType !== 'mouse';
    if (!isTouch) e.preventDefault();
    e.stopPropagation();
    setPendingEmptySlot(null);

    const blk = seg.block;
    const rect = e.currentTarget.getBoundingClientRect();
    const segStartUtc =
      seg.part === 'single' || seg.part === 'start'
        ? blk.startUtc
        : zonedLocalToUtcMs(seg.dateStr, seg.startMin, displayTimezone);
    const segOffsetMin = Math.round((segStartUtc - blk.startUtc) / 60000);
    const pointerWithinSegMin = Math.max(
      0,
      Math.min(seg.endMin - seg.startMin, ((e.clientY - rect.top) / rowHeight) * 60)
    );
    const grabOffsetMin = segOffsetMin + pointerWithinSegMin;
    const durationMs = Math.max(60000, blk.endUtc - blk.startUtc);
    const durationMin = Math.max(1, Math.round(durationMs / 60000));
    const additive = multiSelectMode || e.shiftKey || e.metaKey || e.ctrlKey;

    dragSessionRef.current = {
      mode: 'move',
      pointerId: e.pointerId,
      block: blk,
      anchorDateStr: seg.dateStr,
      durationMs,
      durationMin,
      grabOffsetMin,
      pointerOffsetX: e.clientX - rect.left,
      ghostWidth: Math.min(230, rect.width),
      downX: e.clientX,
      downY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      additive,
      activated: false,
      targetStartUtc: blk.startUtc,
      targetEndUtc: blk.endUtc,
      touch: isTouch,
      armed: false,
      holdTimer: null,
    };
    if (isTouch) armTouchHold(blk.id);
  };

  const handleResizePointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    seg: ProjectedBlockSegment,
    edge: 'start' | 'end'
  ) => {
    if (readOnly || e.button !== 0 || dragSessionRef.current) return;
    // Pen on a coarse-pointer device pans like a finger, so it takes the hold path too.
    const isTouch = e.pointerType !== 'mouse';
    if (!isTouch) e.preventDefault();
    e.stopPropagation();
    setPendingEmptySlot(null);

    const blk = seg.block;
    const durationMs = Math.max(60000, blk.endUtc - blk.startUtc);
    const durationMin = Math.max(1, Math.round(durationMs / 60000));
    const mode: DragMode = edge === 'start' ? 'resize-start' : 'resize-end';

    dragSessionRef.current = {
      mode,
      pointerId: e.pointerId,
      block: blk,
      anchorDateStr: seg.dateStr,
      durationMs,
      durationMin,
      grabOffsetMin: 0,
      pointerOffsetX: 0,
      ghostWidth: 200,
      downX: e.clientX,
      downY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      additive: false,
      activated: false,
      targetStartUtc: blk.startUtc,
      targetEndUtc: blk.endUtc,
      touch: isTouch,
      armed: false,
      holdTimer: null,
    };
    if (isTouch) armTouchHold(blk.id);
  };

  // Pre-split active drag shade across day columns
  const {
    shadeByDate,
    shadeCrossesMidnight,
    shadeOverflowStartLabel,
    shadeFirstVisibleDate,
    shadeOverflowEndLabel,
    shadeLastVisibleDate,
  } = useMemo(() => {
    const map = new Map<string, ProjectedBlockSegment[]>();
    if (!activeDrag) {
      return {
        shadeByDate: map,
        shadeCrossesMidnight: false,
        shadeOverflowStartLabel: null as string | null,
        shadeFirstVisibleDate: null as string | null,
        shadeOverflowEndLabel: null as string | null,
        shadeLastVisibleDate: null as string | null,
      };
    }
    const synthetic: TripBlock = {
      ...activeDrag.block,
      startUtc: activeDrag.targetStartUtc,
      endUtc: activeDrag.targetEndUtc,
    };
    const segs = projectBlockSegments(synthetic, displayTimezone);
    const visibleDateSet = new Set(dates);
    let firstVisible: string | null = null;
    let lastVisible: string | null = null;
    let overflowStart: string | null = null;
    let overflowEnd: string | null = null;

    for (const s of segs) {
      if (visibleDateSet.has(s.dateStr)) {
        const list = map.get(s.dateStr) ?? [];
        list.push(s);
        map.set(s.dateStr, list);
        if (firstVisible === null) firstVisible = s.dateStr;
        lastVisible = s.dateStr;
      } else {
        if (s.part === 'single' || s.part === 'start') {
          overflowStart = `${formatShortMonthDay(s.dateStr)} · ${formatMinutes(s.startMin)}`;
        }
        if (s.isLast) {
          overflowEnd = `${formatShortMonthDay(s.dateStr)} · ${formatMinutes(s.endMin)}`;
        }
      }
    }

    return {
      shadeByDate: map,
      shadeCrossesMidnight: segs.length > 1,
      shadeOverflowStartLabel: overflowStart,
      shadeFirstVisibleDate: firstVisible,
      shadeOverflowEndLabel: overflowEnd,
      shadeLastVisibleDate: lastVisible,
    };
  }, [activeDrag, displayTimezone, dates]);

  const activeGhostRangeText = useMemo(() => {
    if (!activeDrag) return '';
    const s = utcMsToZonedParts(activeDrag.targetStartUtc, displayTimezone);
    const eMinus = utcMsToZonedParts(
      Math.max(activeDrag.targetStartUtc, activeDrag.targetEndUtc - 1),
      displayTimezone
    );
    const eExact = utcMsToZonedParts(activeDrag.targetEndUtc, displayTimezone);
    const crosses = s.dateStr !== eMinus.dateStr;
    if (crosses) {
      const endTimeStr = eExact.dateStr !== eMinus.dateStr ? '24:00' : formatMinutes(eExact.minutes);
      return `${formatShortMonthDay(s.dateStr)} ${formatMinutes(s.minutes)} → ${formatShortMonthDay(eMinus.dateStr)} ${endTimeStr}`;
    }
    const endTimeStr = eExact.dateStr !== s.dateStr ? '24:00' : formatMinutes(eExact.minutes);
    return `${formatShortMonthDay(s.dateStr)} · ${formatMinutes(s.minutes)}–${endTimeStr}`;
  }, [activeDrag, displayTimezone]);

  const isDragging = Boolean(activeDrag);
  const showOrderBadges = multiSelectMode || selectedNodes.length >= 2;

  return (
    <div className="relative flex-1 min-h-0 flex flex-col bg-white overflow-hidden">
      {/* Subtle viewport-edge auto-scroll glow overlays */}
      <div
        ref={glowTopRef}
        style={{
          top: stickyHeaderHeight,
          background: 'linear-gradient(to bottom, rgba(37, 99, 235, 0.22), transparent)',
        }}
        className="schedule-edge-glow inset-x-0 h-5"
      />
      <div
        ref={glowBottomRef}
        style={{
          background: 'linear-gradient(to top, rgba(37, 99, 235, 0.22), transparent)',
        }}
        className="schedule-edge-glow inset-x-0 bottom-0 h-5"
      />
      <div
        ref={glowLeftRef}
        style={{
          left: TIME_COL_WIDTH,
          background: 'linear-gradient(to right, rgba(37, 99, 235, 0.22), transparent)',
        }}
        className="schedule-edge-glow inset-y-0 w-5"
      />
      <div
        ref={glowRightRef}
        style={{
          background: 'linear-gradient(to left, rgba(37, 99, 235, 0.22), transparent)',
        }}
        className="schedule-edge-glow inset-y-0 right-0 w-5"
      />

      <div
        ref={scrollWrapRef}
        className="overflow-x-auto overflow-y-auto flex-1 relative bg-white"
        data-testid="schedule-scroll-container"
      >
        <div style={{ width: totalWidth }}>
          {/* 1. Sticky Dated Column Headers */}
          <div
            ref={stickyHeaderRef}
            style={{ display: 'grid', gridTemplateColumns }}
            className="border-b border-slate-200 bg-slate-50 sticky top-0 z-30"
          >
            <div className="sticky left-0 z-30 bg-slate-50 px-2 py-2.5 text-xs font-semibold text-slate-500 border-r border-slate-200 flex items-center">
              {dispShort}
            </div>
            {dates.map((dateStr) => {
              const baseIdx = project.dates.indexOf(dateStr);
              const isBaseDate = baseIdx >= 0;
              const segs = segmentsByDate.get(dateStr) ?? [];
              const stopCount = segs.filter((s) => s.block.kind === 'activity').length;
              const trCount = segs.filter((s) => s.block.kind === 'transition').length;
              const isDropTargetCol = (shadeByDate.get(dateStr)?.length ?? 0) > 0;

              return (
                <div
                  key={dateStr}
                  className={`px-2.5 py-2 border-r border-slate-200 last:border-r-0 flex items-start justify-between gap-1 transition-colors ${
                    isDropTargetCol ? 'bg-blue-50' : 'bg-slate-50'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-bold text-slate-900">
                        {formatNiceDate(dateStr)}
                      </span>
                      <span className="text-[11px] px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-600 font-medium">
                        {isBaseDate ? `Day ${baseIdx + 1}` : 'TZ / Spill'}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      {dateStr} · {stopCount} stops{trCount > 0 ? ` · ${trCount} tr` : ''}
                    </div>
                  </div>
                  {!readOnly && !locked && isBaseDate && project.dates.length > 1 && (
                    <button
                      onClick={() => onDeleteDate(dateStr)}
                      title={`Remove ${dateStr}`}
                      className="p-0.5 rounded text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {/* 2. Morning Start Hotel Row (optional per day) */}
          <div
            style={{ display: 'grid', gridTemplateColumns }}
            className="border-b border-slate-200 bg-slate-50/50"
          >
            <div className="sticky left-0 z-20 bg-slate-50 px-2 py-2 text-[11px] font-semibold text-slate-500 border-r border-slate-200 flex items-center gap-1">
              <BedDouble className="w-3.5 h-3.5 text-rose-500 shrink-0" />
              <span>Start</span>
            </div>
            {dates.map((dateStr) => {
              const items = startHotelsByDate.get(dateStr) ?? [];
              return (
                <div
                  key={dateStr}
                  className="p-1.5 border-r border-slate-200 last:border-r-0 space-y-1"
                >
                  {items.length === 0 ? (
                    readOnly ? (
                      <div className="rounded-lg border border-dashed border-slate-200 px-2 py-1.5 text-xs text-slate-300">
                        No start hotel
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setPendingEmptySlot(null);
                          onAddHotelClick('start', dateStr);
                        }}
                        className="w-full text-left rounded-lg border border-dashed border-slate-300 px-2 py-1.5 text-xs text-slate-400 hover:text-blue-600 hover:border-blue-400 hover:bg-blue-50/40 transition flex items-center gap-1 cursor-pointer"
                      >
                        <Plus className="w-3 h-3" />
                        <span>Set start / hotel</span>
                      </button>
                    )
                  ) : (
                    items.map(({ hotel, displayTime, subTag }) => {
                      const key = `hotel:${hotel.id}`;
                      const orderIdx = selectedNodes.indexOf(key);
                      const isEditing =
                        !readOnly && editorTarget?.type === 'hotel' && editorTarget.id === hotel.id;
                      const hDiff = hotelDiffStatus.get(hotel.id);
                      return (
                        <div
                          key={hotel.id}
                          onClick={(e) => {
                            if (readOnly) return;
                            setPendingEmptySlot(null);
                            const additive =
                              multiSelectMode || e.shiftKey || e.metaKey || e.ctrlKey;
                            onSelectHotel(hotel, additive);
                          }}
                          onDoubleClick={() => {
                            if (readOnly) return;
                            onDoubleClickHotel?.(hotel);
                          }}
                          className={`rounded-lg border px-2 py-1.5 ${readOnly ? '' : 'cursor-pointer'} bg-white transition flex items-center justify-between gap-1.5 ${
                            hDiff === 'added'
                              ? 'border-emerald-500 ring-2 ring-emerald-500/35 bg-emerald-50/40'
                              : hDiff === 'modified'
                                ? 'border-amber-500 ring-2 ring-amber-500/35 bg-amber-50/40'
                                : isEditing
                                  ? 'border-blue-500 ring-2 ring-blue-500/30'
                                  : orderIdx >= 0
                                    ? 'border-emerald-500 ring-2 ring-emerald-500/25'
                                    : 'border-slate-200 hover:border-blue-400'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-slate-900 truncate flex items-center gap-1">
                              <BedDouble className="w-3 h-3 text-rose-500 shrink-0" />
                              <span className="truncate">{hotel.name}</span>
                              {hDiff && (
                                <span
                                  className={`text-[10px] px-1 rounded font-semibold shrink-0 ${
                                    hDiff === 'added'
                                      ? 'bg-emerald-100 text-emerald-800'
                                      : 'bg-amber-100 text-amber-800'
                                  }`}
                                >
                                  {hDiff === 'added' ? '+New' : '~Edit'}
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-500 truncate">
                              Depart {displayTime}
                            </div>
                            {subTag && (
                              <div className="text-[11px] text-blue-600 font-medium truncate">
                                {subTag}
                              </div>
                            )}
                          </div>
                          {showOrderBadges && orderIdx >= 0 && (
                            <span className="w-5 h-5 rounded-full bg-emerald-600 text-white text-xs font-bold flex items-center justify-center shrink-0">
                              {orderIdx + 1}
                            </span>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              );
            })}
          </div>

          {/* 3. Main Vertical Time Grid (Full 00:00 – 24:00) */}
          <div
            ref={gridBodyRef}
            data-testid="schedule-grid-body"
            style={{
              display: 'grid',
              gridTemplateColumns,
              height: TOTAL_HOURS * rowHeight,
            }}
            className="relative"
          >
            {/* Sticky Left Time Axis */}
            <div className="sticky left-0 z-20 bg-white border-r border-slate-200">
              {hours.map((h) => (
                <div
                  key={h}
                  style={{ height: rowHeight }}
                  className="px-2 pt-0.5 text-[11px] font-mono text-slate-400 border-b border-slate-100 relative select-none"
                >
                  {String(h).padStart(2, '0')}:00
                  {showQuarterLabels && (
                    <div
                      style={{ top: '25%' }}
                      className="absolute right-1.5 -translate-y-1/2 text-[10px] font-mono text-slate-300"
                    >
                      :15
                    </div>
                  )}
                  {showHalfLabels && (
                    <div
                      style={{ top: '50%' }}
                      className="absolute right-1.5 -translate-y-1/2 text-[10px] font-mono text-slate-400/75"
                    >
                      :30
                    </div>
                  )}
                  {showQuarterLabels && (
                    <div
                      style={{ top: '75%' }}
                      className="absolute right-1.5 -translate-y-1/2 text-[10px] font-mono text-slate-300"
                    >
                      :45
                    </div>
                  )}
                </div>
              ))}
            </div>

            {/* Day Columns */}
            {dates.map((dateStr) => {
              const segs = segmentsByDate.get(dateStr) ?? [];
              const remSegs = removedSegmentsByDate.get(dateStr) ?? [];
              const shadeSegs = shadeByDate.get(dateStr) ?? [];
              const isChipSeg = (sg: { block: { id: string; kind: string }; startMin: number; endMin: number }) =>
                sg.block.id !== draftBlockId &&
                ((sg.endMin - sg.startMin) / 60) * rowHeight < COMPACT_BLOCK_PX;
              const laneLayout = computeLanes(segs.filter((sg) => !isChipSeg(sg)));
              const chipSegs = segs.filter(isChipSeg).sort((a, b) => a.startMin - b.startMin);
              const chipOrder = new Map(chipSegs.map((sg, i) => [`${sg.block.id}_${sg.part}_${sg.dateStr}`, i]));
              const chipRects = chipSegs.map((sg) => {
                const y = ((sg.startMin - START_HOUR * 60) / 60) * rowHeight;
                return { top: y, bottom: y + CHIP_H };
              });
              const reserveFor = (sg: { startMin: number; endMin: number }) => {
                const t = ((sg.startMin - START_HOUR * 60) / 60) * rowHeight;
                const bt = t + Math.max(20, ((sg.endMin - sg.startMin) / 60) * rowHeight);
                return chipRects.some((r) => r.top < bt - 1 && r.bottom > t + 1) ? CHIP_RESERVE_PX : 0;
              };

              return (
                <div
                  key={dateStr}
                  data-day-date={dateStr}
                  className="relative border-r border-slate-200 last:border-r-0"
                >
                  {/* Hourly & 15-min tick slots */}
                  {hours.map((h) => (
                    <div
                      key={h}
                      style={{ height: rowHeight }}
                      onClick={() => {
                        if (!readOnly && !locked && !isDragging) {
                          setPendingEmptySlot({ dateStr, hour: h });
                        }
                      }}
                      title={
                        readOnly
                          ? 'Historical preview (read-only)'
                          : `Click to select ${dateStr} at ${String(h).padStart(2, '0')}:00 ${dispShort}`
                      }
                      className={`border-b border-slate-100 relative ${
                        readOnly ? '' : 'hover:bg-blue-50/40 cursor-pointer'
                      } transition-colors`}
                    >
                      {(rowHeight >= 48 || isDragging) && (
                        <div
                          style={{ top: '25%' }}
                          className={`absolute inset-x-0 border-t border-dotted border-slate-300 pointer-events-none ${
                            isDragging ? 'opacity-65' : 'opacity-25'
                          }`}
                        />
                      )}
                      <div
                        style={{ top: '50%' }}
                        className={`absolute inset-x-0 border-t border-dashed border-slate-300 pointer-events-none ${
                          isDragging ? 'opacity-80' : 'opacity-40'
                        }`}
                      />
                      {(rowHeight >= 48 || isDragging) && (
                        <div
                          style={{ top: '75%' }}
                          className={`absolute inset-x-0 border-t border-dotted border-slate-300 pointer-events-none ${
                            isDragging ? 'opacity-65' : 'opacity-25'
                          }`}
                        />
                      )}
                    </div>
                  ))}

                  {/* Removed Ghost Blocks (visible during History Diff Preview) */}
                  {remSegs.map((seg) => {
                    const b = seg.block;
                    const top = ((seg.startMin - START_HOUR * 60) / 60) * rowHeight;
                    const height = Math.max(
                      24,
                      ((seg.endMin - seg.startMin) / 60) * rowHeight - 2
                    );
                    return (
                      <div
                        key={`rem_${b.id}_${seg.part}_${seg.dateStr}`}
                        style={{ top: top + 1, height }}
                        data-testid={`diff-removed-${b.id}`}
                        className="absolute left-1.5 right-1.5 rounded-lg border-2 border-dashed border-rose-400 bg-rose-50/75 px-2 py-1 overflow-hidden pointer-events-none opacity-85"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-[11px] font-mono text-rose-700/80">
                            {formatMinutes(seg.startMin)}–{formatMinutes(seg.endMin)}
                          </span>
                          <span className="text-[10px] px-1 py-0.5 rounded bg-rose-200 text-rose-900 font-semibold">
                            - Removed
                          </span>
                        </div>
                        <div className="text-xs font-semibold text-rose-900 line-through truncate">
                          {b.topic}
                        </div>
                      </div>
                    );
                  })}

                  {/* Hotel-hours shading (before departure / after arrival) */}
                  {(() => {
                    const hs = hotelShadeByDate.get(dateStr);
                    if (!hs) return null;
                    const toPx = (m: number) => ((m - START_HOUR * 60) / 60) * rowHeight;
                    return (
                      <>
                        {hs.untilMin !== undefined && hs.untilMin > 0 && (
                          <div
                            data-testid={`hotel-shade-start-${dateStr}`}
                            title={`Hotel time until ${formatMinutes(hs.untilMin)}`}
                            style={{ top: 0, height: toPx(hs.untilMin) }}
                            className="hotel-shade absolute left-0 right-0 pointer-events-none flex items-end justify-center"
                          >
                            <span className="hotel-shade-label">
                              Hotel · leaves {formatMinutes(hs.untilMin)}
                            </span>
                          </div>
                        )}
                        {hs.fromMin !== undefined && hs.fromMin < 1440 && (
                          <div
                            data-testid={`hotel-shade-end-${dateStr}`}
                            title={`Hotel time from ${formatMinutes(hs.fromMin)}`}
                            style={{ top: toPx(hs.fromMin), height: toPx(1440) - toPx(hs.fromMin) }}
                            className="hotel-shade absolute left-0 right-0 pointer-events-none flex items-start justify-center"
                          >
                            <span className="hotel-shade-label">
                              Hotel · back {formatMinutes(hs.fromMin)}
                            </span>
                          </div>
                        )}
                      </>
                    );
                  })()}

                  {/* Rendered Activity & Transition Segments (including cross-day start / mid / end) */}
                  {segs.map((seg) => {
                    const b = seg.block;
                    const isStartPart = seg.part === 'start';
                    const isMidPart = seg.part === 'cont' && !seg.isLast;
                    const isEndPart = seg.part === 'cont' && seg.isLast;

                    const top = ((seg.startMin - START_HOUR * 60) / 60) * rowHeight;
                    const bottomTrim = isStartPart || isMidPart ? 0 : 2;
                    const topOffset = isEndPart || isMidPart ? 0 : 1;
                    const rawHeight = ((seg.endMin - seg.startMin) / 60) * rowHeight - bottomTrim;
                    const height = Math.max(20, rawHeight);

                    const isBeingDragged = activeDrag?.blockId === b.id;
                    const isEditing =
                      !readOnly && editorTarget?.type === 'block' && editorTarget.id === b.id;
                    const diffBadge = blockDiffStatus.get(b.id);

                    const radiusClass = isStartPart
                      ? 'rounded-t-lg rounded-b-none border-b-0'
                      : isEndPart
                        ? 'rounded-b-lg rounded-t-none border-t-dashed'
                        : isMidPart
                          ? 'rounded-none border-y-0'
                          : 'rounded-lg';

                    const contBadge = isStartPart
                      ? `→ ${formatShortMonthDay(addDaysIso(seg.dateStr, 1))}`
                      : isEndPart || isMidPart
                        ? '↳ cont.'
                        : null;

                    const canResizeStart = !readOnly && !locked && (seg.part === 'single' || isStartPart);
                    const canResizeEnd = !readOnly && !locked && (seg.part === 'single' || isEndPart);

                    if (isChipSeg(seg)) {
                      const isTr = b.kind === 'transition';
                      const tone = isTr ? CHIP_TONE.transition : (CHIP_TONE[b.category] ?? CHIP_TONE.other);
                      const stripH = Math.max(4, ((seg.endMin - seg.startMin) / 60) * rowHeight - 1);
                      const label = formatChipDuration(
                        Math.max(1, Math.round((b.endUtc - b.startUtc) / 60000))
                      );
                      const order = chipOrder.get(`${b.id}_${seg.part}_${seg.dateStr}`) ?? 0;
                      return (
                        <div
                          key={`${b.id}_${seg.part}_${seg.dateStr}`}
                          data-testid={`block-seg-${b.id}-${seg.dateStr}`}
                          data-block-id={b.id}
                          onPointerDown={(e) => handleSegmentPointerDown(e, seg)}
                          {...hoverHandlers(b.id)}
                          aria-label={`${b.topic}, ${formatMinutes(seg.startMin)}–${formatMinutes(seg.endMin)}`}
                          onDoubleClick={(e) => {
                            if (
                              readOnly || locked ||
                              (e.target as HTMLElement).closest('button, [data-resize-handle]')
                            )
                              return;
                            onDoubleClickBlock?.(b);
                          }}
                          style={{ top: top + topOffset, height: stripH, left: BLOCK_INSET_PX, right: 0 }}
                          className={`schedule-block-draggable group absolute border-l-[3px] ${tone.strip} ${
                            readOnly ? '' : 'cursor-grab active:cursor-grabbing'
                          } ${
                            isBeingDragged
                              ? 'opacity-30 grayscale-[45%]'
                              : diffBadge === 'added'
                                ? 'ring-2 ring-emerald-500/60'
                                : diffBadge === 'modified'
                                  ? 'ring-2 ring-amber-500/60'
                                  : isEditing
                                    ? 'ring-2 ring-blue-500/60'
                                    : ''
                          }`}
                        >
                          {canResizeStart && (
                            <div
                              data-resize-handle="start"
                              data-testid={`block-resize-start-${b.id}`}
                              title="Drag top edge to resize start time"
                              onPointerDown={(e) => handleResizePointerDown(e, seg, 'start')}
                              className="block-resize-handle block-resize-handle-top"
                            />
                          )}
                          <div className={`absolute right-0 top-0 bottom-0 w-1 ${tone.bar}`} />
                          <div
                            data-testid={isTr ? 'transition-chip' : 'activity-chip'}
                            title={`${b.topic} · ${formatMinutes(seg.startMin)}–${formatMinutes(seg.endMin)}`}
                            style={{ zIndex: 6 + order, height: CHIP_H, boxShadow: '0 -1px 0 rgba(15,23,42,0.22)' }}
                            className={`dur-chip absolute right-1 top-0 flex items-center gap-1 pl-1.5 pr-1.5 rounded-l-lg border border-r-0 text-[11px] leading-none font-semibold whitespace-nowrap ${tone.chip}`}
                          >
                            {isTr && <ModeIcon mode={b.travelMode} />}
                            <span>{label}</span>
                            {!readOnly && !locked && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setPendingEmptySlot(null);
                                  onDeleteBlock(b.id);
                                }}
                                title="Delete"
                                className="hidden group-hover:inline-flex p-0 text-current/60 hover:text-rose-600 cursor-pointer"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                          {canResizeEnd && (
                            <div
                              data-resize-handle="end"
                              data-testid={`block-resize-end-${b.id}`}
                              title="Drag bottom edge to resize end time"
                              onPointerDown={(e) => handleResizePointerDown(e, seg, 'end')}
                              className="block-resize-handle block-resize-handle-bottom"
                            />
                          )}
                        </div>
                      );
                    }

                    if (b.kind === 'transition') {
                      const { from, to } = resolveTransitionEndpoints(project, blocks, hotels, b);
                      const durationMins = Math.max(1, Math.round((b.endUtc - b.startUtc) / 60000));
                      return (
                        <div
                          key={`${b.id}_${seg.part}_${seg.dateStr}`}
                          data-testid={`block-seg-${b.id}-${seg.dateStr}`}
                          data-block-id={b.id}
                          onPointerDown={(e) => handleSegmentPointerDown(e, seg)}
                          {...hoverHandlers(b.id)}
                          aria-label={`${b.topic}, ${formatMinutes(seg.startMin)}–${formatMinutes(seg.endMin)}`}
                          onDoubleClick={(e) => {
                            if (
                              readOnly || locked ||
                              (e.target as HTMLElement).closest('button, [data-resize-handle]')
                            )
                              return;
                            onDoubleClickBlock?.(b);
                          }}
                          style={{ top: top + topOffset, height, ...laneStyle(laneLayout.info.get(`${b.id}_${seg.part}_${seg.dateStr}`), reserveFor(seg)) }}
                          className={`schedule-block-draggable lane-block absolute ${radiusClass} border px-2 py-px ${
                            readOnly ? '' : 'cursor-grab active:cursor-grabbing'
                          } overflow-hidden transition bg-indigo-100 text-indigo-950 ${
                            armedBlockId === b.id ? 'ring-2 ring-blue-500 shadow-lg scale-[1.02] z-20' : ''
                          } ${
                            isBeingDragged
                              ? 'opacity-30 grayscale-[45%]'
                              : diffBadge === 'added'
                                ? 'border-emerald-500 ring-2 ring-emerald-500/40 bg-emerald-50/75 z-10'
                                : diffBadge === 'modified'
                                  ? 'border-amber-500 ring-2 ring-amber-500/40 bg-amber-50/75 z-10'
                                  : isEditing
                                    ? 'border-blue-600 ring-2 ring-blue-500/35 z-10'
                                    : 'border-indigo-300 hover:border-indigo-500'
                          }`}
                        >
                          {canResizeStart && (
                            <div
                              data-resize-handle="start"
                              data-testid={`block-resize-start-${b.id}`}
                              title="Drag top edge to resize start time"
                              onPointerDown={(e) => handleResizePointerDown(e, seg, 'start')}
                              className="block-resize-handle block-resize-handle-top"
                            />
                          )}
                          <div className="flex items-center justify-between gap-1">
                            <div className="flex items-center gap-1 min-w-0">
                              <ModeIcon mode={b.travelMode} />
                              <span className="text-[11px] font-semibold text-indigo-950 shrink-0">
                                {b.durationText || `${durationMins}m`}
                              </span>
                              {(laneLayout.info.get(`${b.id}_${seg.part}_${seg.dateStr}`)?.lanes ?? 1) === 1 && (from.label || to.label) && (
                                <span className="text-[11px] text-indigo-700/80 truncate">
                                  {from.location || from.label} → {to.location || to.label}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
{(laneLayout.info.get(`${b.id}_${seg.part}_${seg.dateStr}`)?.overlaps ?? 0) > 0 && (
                                <span
                                  data-testid="overlap-badge"
                                  title={`Overlaps ${laneLayout.info.get(`${b.id}_${seg.part}_${seg.dateStr}`)?.overlaps} other block(s)`}
                                  className="inline-flex items-center gap-0.5 text-[10px] px-1 rounded bg-amber-100 text-amber-800 font-semibold"
                                >
                                  <AlertTriangle className="w-2.5 h-2.5" />
                                  {laneLayout.info.get(`${b.id}_${seg.part}_${seg.dateStr}`)?.overlaps}
                                </span>
                              )}
                              {contBadge && (
                                <span className="text-[10px] px-1 rounded bg-indigo-100 text-indigo-700 font-semibold">
                                  {contBadge}
                                </span>
                              )}
                              {diffBadge && (
                                <span
                                  className={`text-[10px] px-1 rounded font-semibold ${
                                    diffBadge === 'added'
                                      ? 'bg-emerald-100 text-emerald-800'
                                      : 'bg-amber-100 text-amber-800'
                                  }`}
                                >
                                  {diffBadge === 'added' ? '+Added' : '~Edited'}
                                </span>
                              )}
                              {b.updatedBy === 'agent' && (
                                <span
                                  title="Edited by MCP"
                                  role="img"
                                  aria-label="Edited by MCP"
                                  className="w-1.5 h-1.5 rounded-full bg-violet-500"
                                />
                              )}
                              {!readOnly && !locked && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setPendingEmptySlot(null);
                                    onDeleteBlock(b.id);
                                  }}
                                  title="Delete transition"
                                  className="p-0.5 text-indigo-400 hover:text-rose-600 cursor-pointer"
                                >
                                  <X className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          </div>
                          {height >= 40 && (
                            <div className="text-[11px] font-mono text-indigo-700/80 truncate">
                              {formatMinutes(seg.startMin)}–{formatMinutes(seg.endMin)}
                            </div>
                          )}
                          {canResizeEnd && (
                            <div
                              data-resize-handle="end"
                              data-testid={`block-resize-end-${b.id}`}
                              title="Drag bottom edge to resize end time"
                              onPointerDown={(e) => handleResizePointerDown(e, seg, 'end')}
                              className="block-resize-handle block-resize-handle-bottom"
                            />
                          )}
                        </div>
                      );
                    }

                    // Activity Block
                    const nodeKey = `blk:${b.id}`;
                    const orderIdx = selectedNodes.indexOf(nodeKey);
                    const borderAccent = CATEGORY_BORDER[b.category] ?? 'border-l-blue-500';
                
                    return (
                      <div
                        key={`${b.id}_${seg.part}_${seg.dateStr}`}
                        data-testid={`block-seg-${b.id}-${seg.dateStr}`}
                        data-block-id={b.id}
                        onPointerDown={(e) => handleSegmentPointerDown(e, seg)}
                        {...hoverHandlers(b.id)}
                          aria-label={`${b.topic}, ${formatMinutes(seg.startMin)}–${formatMinutes(seg.endMin)}`}
                        onDoubleClick={(e) => {
                          if (
                            readOnly || locked ||
                            (e.target as HTMLElement).closest('button, [data-resize-handle]')
                          )
                            return;
                          onDoubleClickBlock?.(b);
                        }}
                        style={{
                          top: top + topOffset,
                          height,
                          ...laneStyle(laneLayout.info.get(`${b.id}_${seg.part}_${seg.dateStr}`), reserveFor(seg)),
                          ...(b.id === draftBlockId
                            ? {
                                background:
                                  'repeating-linear-gradient(135deg, rgba(139,92,246,0.14) 0 8px, rgba(255,255,255,0.9) 8px 16px)',
                              }
                            : {}),
                        }}
                        className={`schedule-block-draggable lane-block absolute ${radiusClass} bg-white border border-l-4 ${borderAccent} px-2 py-px ${
                          readOnly ? '' : 'cursor-grab active:cursor-grabbing'
                        } overflow-hidden shadow-xs transition ${
                          armedBlockId === b.id ? 'ring-2 ring-blue-500 shadow-lg scale-[1.02] z-20' : ''
                        } ${
                          isBeingDragged
                            ? 'opacity-30 grayscale-[45%]'
                            : b.id === draftBlockId
                              ? 'border-violet-500 border-dashed ring-2 ring-violet-400/40 z-10 draft-block-pulse'
                              : diffBadge === 'added'
                              ? 'border-emerald-500 ring-2 ring-emerald-500/40 bg-emerald-50/40 z-10'
                              : diffBadge === 'modified'
                                ? 'border-amber-500 ring-2 ring-amber-500/40 bg-amber-50/40 z-10'
                                : isEditing
                                  ? 'border-blue-500 ring-2 ring-blue-500/30 z-10'
                                  : orderIdx >= 0
                                    ? 'border-emerald-500 ring-2 ring-emerald-500/25'
                                    : 'border-slate-200 hover:border-slate-400'
                        }`}
                      >
                        {canResizeStart && (
                          <div
                            data-resize-handle="start"
                            data-testid={`block-resize-start-${b.id}`}
                            title="Drag top edge to resize start time"
                            onPointerDown={(e) => handleResizePointerDown(e, seg, 'start')}
                            className="block-resize-handle block-resize-handle-top"
                          />
                        )}
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-xs font-semibold text-slate-900 truncate">
                            {b.topic}
                          </span>
                          <div className="flex items-center gap-1 shrink-0">
                            {b.id === draftBlockId && (
                              <span
                                data-testid="draft-badge"
                                className="text-[10px] px-1 rounded bg-violet-600 text-white font-bold tracking-wide"
                              >
                                DRAFT
                              </span>
                            )}
{(laneLayout.info.get(`${b.id}_${seg.part}_${seg.dateStr}`)?.overlaps ?? 0) > 0 && (
                                <span
                                  data-testid="overlap-badge"
                                  title={`Overlaps ${laneLayout.info.get(`${b.id}_${seg.part}_${seg.dateStr}`)?.overlaps} other block(s)`}
                                  className="inline-flex items-center gap-0.5 text-[10px] px-1 rounded bg-amber-100 text-amber-800 font-semibold"
                                >
                                  <AlertTriangle className="w-2.5 h-2.5" />
                                  {laneLayout.info.get(`${b.id}_${seg.part}_${seg.dateStr}`)?.overlaps}
                                </span>
                              )}
                            {contBadge && (
                              <span className="text-[10px] px-1 rounded bg-blue-50 text-blue-700 font-semibold">
                                {contBadge}
                              </span>
                            )}
                            {diffBadge && (
                              <span
                                className={`text-[10px] px-1 rounded font-semibold ${
                                  diffBadge === 'added'
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : 'bg-amber-100 text-amber-800'
                                }`}
                              >
                                {diffBadge === 'added' ? '+Added' : '~Edited'}
                              </span>
                            )}
                            {b.updatedBy === 'agent' && (
                              <span
                                title="Edited by MCP"
                                role="img"
                                aria-label="Edited by MCP"
                                className="w-1.5 h-1.5 rounded-full bg-violet-500"
                              />
                            )}
                            {showOrderBadges && orderIdx >= 0 && (
                              <span className="w-5 h-5 rounded-full bg-emerald-600 text-white text-xs font-bold flex items-center justify-center">
                                {orderIdx + 1}
                              </span>
                            )}
                            {!readOnly && !locked && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setPendingEmptySlot(null);
                                  onDeleteBlock(b.id);
                                }}
                                title="Delete block"
                                className="p-0.5 text-slate-400 hover:text-rose-600 cursor-pointer"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        </div>
                        {height >= 40 && (
                          <div className="text-[11px] font-mono text-slate-500 truncate">
                            {formatMinutes(seg.startMin)}–{formatMinutes(seg.endMin)}
                          </div>
                        )}
                        {canResizeEnd && (
                          <div
                            data-resize-handle="end"
                            data-testid={`block-resize-end-${b.id}`}
                            title="Drag bottom edge to resize end time"
                            onPointerDown={(e) => handleResizePointerDown(e, seg, 'end')}
                            className="block-resize-handle block-resize-handle-bottom"
                          />
                        )}
                      </div>
                    );
                  })}

                  {laneLayout.bands.map((bd, i) => (
                    <div
                      key={`conflict_${i}`}
                      data-testid="overlap-band"
                      style={{
                        top: ((bd.top - START_HOUR * 60) / 60) * rowHeight,
                        height: ((bd.bottom - bd.top) / 60) * rowHeight,
                      }}
                      className="overlap-band absolute left-px pointer-events-none"
                    />
                  ))}

                  {/* Shaded Drop Target Preview (15-min snapped, splits cleanly across midnight) */}
                  {activeDrag &&
                    shadeSegs.map((sh) => {
                      const shadeTop = ((sh.startMin - START_HOUR * 60) / 60) * rowHeight;
                      const shadeHeight = Math.max(
                        18,
                        ((sh.endMin - sh.startMin) / 60) * rowHeight
                      );
                      const isStart = sh.part === 'start';
                      const isMid = sh.part === 'cont' && !sh.isLast;
                      const isEnd = sh.part === 'cont' && sh.isLast;
                      const isOverflowFirstVisible =
                        Boolean(shadeOverflowStartLabel) && sh.dateStr === shadeFirstVisibleDate;
                      const showTopPill =
                        sh.part === 'single' || isStart || isOverflowFirstVisible;
                      const isOverflowLastVisible =
                        Boolean(shadeOverflowEndLabel) && sh.dateStr === shadeLastVisibleDate;
                      const showBottomPill =
                        sh.part === 'single' || isEnd || isOverflowLastVisible;

                      const splitClass = isStart
                        ? 'schedule-drop-shade-split-top'
                        : isMid
                          ? 'schedule-drop-shade-split-mid'
                          : isEnd
                            ? 'schedule-drop-shade-split-end'
                            : '';

                      const startLabel = isOverflowFirstVisible
                        ? `← ${shadeOverflowStartLabel}`
                        : shadeCrossesMidnight
                          ? `${formatShortMonthDay(sh.dateStr)} · ${formatMinutes(sh.startMin)}`
                          : formatMinutes(sh.startMin);
                      const endLabel = isOverflowLastVisible
                        ? `→ ${shadeOverflowEndLabel}`
                        : shadeCrossesMidnight
                          ? `${formatShortMonthDay(sh.dateStr)} · ${formatMinutes(sh.endMin)}`
                          : formatMinutes(sh.endMin);

                      return (
                        <div
                          key={`shade_${sh.dateStr}_${sh.part}`}
                          data-testid={`drop-shade-${sh.dateStr}`}
                          style={{ top: shadeTop, height: shadeHeight }}
                          className={`schedule-drop-shade ${splitClass} absolute left-1.5 right-1.5 rounded-lg flex flex-col items-center justify-center`}
                        >
                          {showTopPill ? (
                            <div
                              data-testid="drop-shade-start-pill"
                              className="schedule-boundary-pill schedule-boundary-pill-top"
                            >
                              {startLabel}
                            </div>
                          ) : (
                            <div className="text-[10px] font-mono text-blue-700 font-semibold pt-0.5">
                              ↳ 00:00
                            </div>
                          )}

                          {shadeHeight >= 40 && (
                            <div className="text-[11px] font-semibold text-blue-700 px-2 text-center truncate">
                              {isStart
                                ? `Continues → ${formatShortMonthDay(addDaysIso(sh.dateStr, 1))}`
                                : isEnd
                                  ? `Ends on ${formatShortMonthDay(sh.dateStr)}`
                                  : isMid
                                    ? 'Full day'
                                    : activeDrag.mode === 'move'
                                      ? `Drop · ${formatDurationShort(activeDrag.durationMin)}`
                                      : `Resize · ${formatDurationShort(activeDrag.durationMin)}${
                                          activeDrag.deltaMin !== 0
                                            ? ` (${activeDrag.deltaMin > 0 ? `+${activeDrag.deltaMin}` : activeDrag.deltaMin}m)`
                                            : ''
                                        }`}
                            </div>
                          )}

                          {showBottomPill ? (
                            <div
                              data-testid="drop-shade-end-pill"
                              className="schedule-boundary-pill schedule-boundary-pill-bottom"
                            >
                              {endLabel}
                            </div>
                          ) : (
                            <div className="text-[10px] font-mono text-blue-700 font-semibold mt-auto pb-0.5">
                              24:00 →
                            </div>
                          )}
                        </div>
                      );
                    })}

                  {/* Empty Slot Shaded Confirmation Box ("Adding blocks?") */}
                  {!readOnly &&
                    !isDragging &&
                    pendingEmptySlot &&
                    pendingEmptySlot.dateStr === dateStr && (() => {
                      const boxH = Math.max(38, rowHeight - 2);
                      const boxTop = Math.min(
                        pendingEmptySlot.hour * rowHeight + 1,
                        TOTAL_HOURS * rowHeight - boxH - 1
                      );
                      const hourLabel = `${String(pendingEmptySlot.hour).padStart(2, '0')}:00`;
                      return (
                        <div
                          data-testid="empty-slot-confirm"
                          style={{ top: boxTop, height: boxH }}
                          onClick={(e) => e.stopPropagation()}
                          className="absolute left-1.5 right-1.5 z-[15] rounded-lg border-2 border-dashed border-blue-400 bg-blue-50/90 backdrop-blur-[1px] px-2 py-1 flex items-center justify-between gap-1.5 shadow-xs"
                        >
                          <button
                            type="button"
                            data-testid="empty-slot-confirm-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              const slot = pendingEmptySlot;
                              setPendingEmptySlot(null);
                              onEmptySlotClick(slot.dateStr, slot.hour);
                            }}
                            className="flex-1 min-w-0 inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md bg-white border border-blue-300 text-blue-700 hover:bg-blue-600 hover:text-white hover:border-blue-600 text-xs font-semibold shadow-2xs transition cursor-pointer truncate"
                          >
                            <Plus className="w-3.5 h-3.5 shrink-0" />
                            <span className="truncate">Adding blocks?</span>
                            {rowHeight >= 52 && (
                              <span className="text-[10px] font-mono opacity-75 shrink-0">
                                {hourLabel}
                              </span>
                            )}
                          </button>
                          <button
                            type="button"
                            data-testid="empty-slot-dismiss-btn"
                            aria-label="Dismiss add block prompt"
                            title="Dismiss"
                            onClick={(e) => {
                              e.stopPropagation();
                              setPendingEmptySlot(null);
                            }}
                            className="p-1 rounded-md text-blue-400 hover:text-slate-700 hover:bg-white/80 cursor-pointer shrink-0"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      );
                    })()}
                </div>
              );
            })}
          </div>

          {/* 4. Evening End Hotel Row (optional per day, independent from Start) */}
          <div
            style={{ display: 'grid', gridTemplateColumns }}
            className="border-t border-slate-200 bg-slate-50/50"
          >
            <div className="sticky left-0 z-20 bg-slate-50 px-2 py-2 text-[11px] font-semibold text-slate-500 border-r border-slate-200 flex items-center gap-1">
              <Moon className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
              <span>End</span>
            </div>
            {dates.map((dateStr) => {
              const items = endHotelsByDate.get(dateStr) ?? [];
              return (
                <div
                  key={dateStr}
                  className="p-1.5 border-r border-slate-200 last:border-r-0 space-y-1"
                >
                  {items.length === 0 ? (
                    readOnly ? (
                      <div className="rounded-lg border border-dashed border-slate-200 px-2 py-1.5 text-xs text-slate-300">
                        No end hotel
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setPendingEmptySlot(null);
                          onAddHotelClick('end', dateStr);
                        }}
                        className="w-full text-left rounded-lg border border-dashed border-slate-300 px-2 py-1.5 text-xs text-slate-400 hover:text-indigo-600 hover:border-indigo-400 hover:bg-indigo-50/40 transition flex items-center gap-1 cursor-pointer"
                      >
                        <Plus className="w-3 h-3" />
                        <span>Set end / hotel</span>
                      </button>
                    )
                  ) : (
                    items.map(({ hotel, displayTime, subTag }) => {
                      const key = `hotel:${hotel.id}`;
                      const orderIdx = selectedNodes.indexOf(key);
                      const isEditing =
                        !readOnly && editorTarget?.type === 'hotel' && editorTarget.id === hotel.id;
                      const hDiff = hotelDiffStatus.get(hotel.id);
                      return (
                        <div
                          key={hotel.id}
                          onClick={(e) => {
                            if (readOnly) return;
                            setPendingEmptySlot(null);
                            const additive =
                              multiSelectMode || e.shiftKey || e.metaKey || e.ctrlKey;
                            onSelectHotel(hotel, additive);
                          }}
                          onDoubleClick={() => {
                            if (readOnly) return;
                            onDoubleClickHotel?.(hotel);
                          }}
                          className={`rounded-lg border px-2 py-1.5 ${readOnly ? '' : 'cursor-pointer'} bg-white transition flex items-center justify-between gap-1.5 ${
                            hDiff === 'added'
                              ? 'border-emerald-500 ring-2 ring-emerald-500/35 bg-emerald-50/40'
                              : hDiff === 'modified'
                                ? 'border-amber-500 ring-2 ring-amber-500/35 bg-amber-50/40'
                                : isEditing
                                  ? 'border-blue-500 ring-2 ring-blue-500/30'
                                  : orderIdx >= 0
                                    ? 'border-emerald-500 ring-2 ring-emerald-500/25'
                                    : 'border-slate-200 hover:border-indigo-400'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-slate-900 truncate flex items-center gap-1">
                              <Moon className="w-3 h-3 text-indigo-500 shrink-0" />
                              <span className="truncate">{hotel.name}</span>
                              {hDiff && (
                                <span
                                  className={`text-[10px] px-1 rounded font-semibold shrink-0 ${
                                    hDiff === 'added'
                                      ? 'bg-emerald-100 text-emerald-800'
                                      : 'bg-amber-100 text-amber-800'
                                  }`}
                                >
                                  {hDiff === 'added' ? '+New' : '~Edit'}
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-500 truncate">
                              Arrive {displayTime}
                            </div>
                            {subTag && (
                              <div className="text-[11px] text-blue-600 font-medium truncate">
                                {subTag}
                              </div>
                            )}
                          </div>
                          {showOrderBadges && orderIdx >= 0 && (
                            <span className="w-5 h-5 rounded-full bg-emerald-600 text-white text-xs font-bold flex items-center justify-center shrink-0">
                              {orderIdx + 1}
                            </span>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Hover detail panel */}
      {hover && !activeDrag && (() => {
        const hb = blocks.find((x) => x.id === hover.blockId);
        if (!hb) return null;
        const W = 280;
        const r = hover.rect;
        // Fit against the schedule pane (not the window): otherwise the card lands on the map.
        const paneRect = gridBodyRef.current?.getBoundingClientRect();
        const paneRight = Math.min(paneRect?.right ?? window.innerWidth, window.innerWidth);
        const paneLeft = Math.max(paneRect?.left ?? 0, 0);
        const fitsRight = r.right + 6 + W <= paneRight - 4;
        const fitsLeft = r.left - 6 - W >= paneLeft + 4;
        // Beside the block when there is room; otherwise above/below so it never covers its own block.
        let left: number;
        let posStyle: React.CSSProperties;
        if (fitsRight || fitsLeft) {
          left = fitsRight ? r.right + 6 : r.left - 6 - W;
          posStyle = { top: Math.min(Math.max(8, r.top), Math.max(8, window.innerHeight - 336)) };
        } else {
          left = Math.min(Math.max(paneLeft + 4, r.left), Math.max(paneLeft + 4, paneRight - W - 4));
          const below = window.innerHeight - r.bottom >= r.top;
          posStyle = below
            ? { top: r.bottom + 6, maxHeight: Math.max(120, Math.min(320, window.innerHeight - r.bottom - 14)) }
            : { bottom: window.innerHeight - r.top + 6, maxHeight: Math.max(120, Math.min(320, r.top - 14)) };
        }
        const sp = utcMsToZonedParts(hb.startUtc, displayTimezone);
        const ep = utcMsToZonedParts(hb.endUtc, displayTimezone);
        const mins = Math.max(1, Math.round((hb.endUtc - hb.startUtc) / 60000));
        const off = getTimezoneOffsetMinutes(displayTimezone, hb.startUtc);
        const offLabel = `GMT${off >= 0 ? '+' : '-'}${Math.floor(Math.abs(off) / 60)}${
          Math.abs(off) % 60 ? ':' + String(Math.abs(off) % 60).padStart(2, '0') : ''
        }`;
        const isT = hb.kind === 'transition';
        const ends = isT ? resolveTransitionEndpoints(project, blocks, hotels, hb) : null;
        const range = `${formatMinutes(sp.minutes)}–${formatMinutes(ep.minutes)}${
          ep.dateStr !== sp.dateStr ? ` (${formatShortMonthDay(ep.dateStr)})` : ''
        }`;
        return (
          <div
            ref={hoverPanelRef}
            data-testid="block-hover-panel"
            role="tooltip"
            onPointerEnter={cancelHoverClose}
            onPointerLeave={() => scheduleHoverClose()}
            style={{ position: 'fixed', left, width: W, ...posStyle }}
            className="z-50 max-h-[320px] overflow-y-auto overscroll-contain rounded-lg border border-slate-200 bg-white shadow-lg p-3 text-xs break-words"
          >
            <div className="font-semibold text-sm text-slate-900 break-words">
              {isT ? `${hb.durationText || formatDurationShort(mins)} · ${hb.travelMode}` : hb.topic}
            </div>
            <div className="mt-1 font-mono text-[11px] text-slate-500">
              {range} · {formatDurationShort(mins)} · {/GMT|UTC/.test(dispShort) ? dispShort : `${dispShort} ${offLabel}`}
            </div>
            {isT && ends && (
              <div className="mt-2 text-slate-700 break-words">
                <span>{ends.from.label}</span>
                <ArrowRight className="w-3 h-3 inline-block mx-1 align-[-2px]" />
                <span>{ends.to.label}</span>
              </div>
            )}
            {!isT && hb.location && (
              <div className="mt-2 flex items-start gap-1 text-slate-700">
                <MapPin className="w-3 h-3 mt-0.5 shrink-0 text-slate-400" />
                <span>
                  {hb.location}
                  {hb.address && <span className="block text-slate-500">{hb.address}</span>}
                </span>
              </div>
            )}
            {isT && hb.costEstimate && <div className="mt-1 text-slate-600">{hb.costEstimate}</div>}
            {hb.notes && (
              <div className="mt-2 text-slate-600 whitespace-pre-wrap">{hb.notes}</div>
            )}
            <div className="mt-2 flex gap-1.5">
              {!isT && (
                <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 capitalize">
                  {hb.category}
                </span>
              )}
              {hb.updatedBy === 'agent' && (
                <span className="px-1.5 py-0.5 rounded bg-violet-100 text-violet-700">
                  Edited by MCP
                </span>
              )}
            </div>
          </div>
        );
      })()}

      {/* Floating Drag Ghost (move mode only; resize uses shaded preview directly) */}
      {activeDrag && activeDrag.mode === 'move' && (
        <div
          ref={ghostRef}
          style={{ width: activeDrag.ghostWidth }}
          className="schedule-floating-ghost rounded-lg bg-white border border-blue-600 px-2.5 py-1.5"
        >
          <div className="text-[11px] font-mono text-blue-700 font-semibold truncate">
            {activeGhostRangeText}
          </div>
          <div className="text-xs font-semibold text-slate-900 truncate">
            {activeDrag.block.topic}
          </div>
        </div>
      )}
    </div>
  );
};
