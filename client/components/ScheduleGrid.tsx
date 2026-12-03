import React, { useMemo } from 'react';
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
  formatMinutes,
  formatNiceDate,
  getTimezoneShortName,
  projectBlockSegments,
  projectHotel,
  resolveTransitionEndpoints,
  utcMsToZonedParts,
} from '../../shared/timezone';

export type EditorTarget =
  | { type: 'block'; id: string }
  | { type: 'hotel'; id: string }
  | { type: 'new-hotel'; slot: HotelSlot; localDate: string }
  | { type: 'new-block'; kind: 'activity' | 'transition'; dateStr: string; startMin: number }
  | { type: 'project' }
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
  readOnly?: boolean;
  previewDiff?: VersionDiff | null;
  onSelectBlock: (block: TripBlock, additive: boolean) => void;
  onSelectHotel: (hotel: DayHotel, additive: boolean) => void;
  onAddHotelClick: (slot: HotelSlot, localDate: string) => void;
  onEmptySlotClick: (dateStr: string, hour: number) => void;
  onMoveBlock: (blockId: string, targetDateStr: string, targetHour: number) => void;
  onDeleteBlock: (blockId: string) => void;
  onDeleteDate: (dateStr: string) => void;
}

const ROW_HEIGHT = 54;
const DAY_COL_WIDTH = 236;
const TIME_COL_WIDTH = 68;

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

export const ScheduleGrid: React.FC<ScheduleGridProps> = ({
  project,
  blocks,
  hotels,
  displayTimezone,
  hotelTzPolicy,
  selectedNodes,
  editorTarget,
  multiSelectMode,
  readOnly = false,
  previewDiff = null,
  onSelectBlock,
  onSelectHotel,
  onAddHotelClick,
  onEmptySlotClick,
  onMoveBlock,
  onDeleteBlock,
  onDeleteDate,
}) => {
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
    minHour,
    maxHour,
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
    const segMap = new Map<string, typeof allSegs>(sortedDates.map((d) => [d, []]));
    const remMap = new Map<string, typeof remSegs>(sortedDates.map((d) => [d, []]));
    let lo = 7;
    let hi = 22;

    for (const seg of allSegs) {
      segMap.get(seg.dateStr)?.push(seg);
      lo = Math.min(lo, Math.floor(seg.startMin / 60));
      hi = Math.max(hi, Math.ceil(seg.endMin / 60));
    }
    for (const seg of remSegs) {
      remMap.get(seg.dateStr)?.push(seg);
      lo = Math.min(lo, Math.floor(seg.startMin / 60));
      hi = Math.max(hi, Math.ceil(seg.endMin / 60));
    }
    for (const list of segMap.values()) {
      list.sort((a, b) => a.startMin - b.startMin);
    }
    for (const list of remMap.values()) {
      list.sort((a, b) => a.startMin - b.startMin);
    }

    lo = Math.max(0, lo);
    hi = Math.min(24, Math.max(lo + 12, hi));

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
      minHour: lo,
      maxHour: hi,
    };
  }, [project.dates, blocks, removedBlocks, hotels, displayTimezone, hotelTzPolicy]);

  const totalHours = maxHour - minHour;
  const totalWidth = TIME_COL_WIDTH + dates.length * DAY_COL_WIDTH;
  const gridTemplateColumns = `${TIME_COL_WIDTH}px repeat(${dates.length}, ${DAY_COL_WIDTH}px)`;

  const hours = useMemo(
    () => Array.from({ length: totalHours }, (_, i) => minHour + i),
    [minHour, totalHours]
  );

  return (
    <div className="overflow-x-auto overflow-y-auto flex-1 relative bg-white" data-testid="schedule-scroll-container">
      <div style={{ width: totalWidth }}>
        {/* 1. Sticky Dated Column Headers */}
        <div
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

            return (
              <div
                key={dateStr}
                className="px-2.5 py-2 border-r border-slate-200 last:border-r-0 flex items-start justify-between gap-1 bg-slate-50"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-bold text-slate-900">
                      {formatNiceDate(dateStr)}
                    </span>
                    <span className="text-[11px] px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-600 font-medium">
                      {isBaseDate ? `Day ${baseIdx + 1}` : 'TZ Shift'}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    {dateStr} · {stopCount} stops{trCount > 0 ? ` · ${trCount} tr` : ''}
                  </div>
                </div>
                {!readOnly && isBaseDate && project.dates.length > 1 && (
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
                      onClick={() => onAddHotelClick('start', dateStr)}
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
                    const isEditing = !readOnly && editorTarget?.type === 'hotel' && editorTarget.id === hotel.id;
                    const hDiff = hotelDiffStatus.get(hotel.id);
                    return (
                      <div
                        key={hotel.id}
                        onClick={(e) => {
                          if (readOnly) return;
                          const additive =
                            multiSelectMode || e.shiftKey || e.metaKey || e.ctrlKey;
                          onSelectHotel(hotel, additive);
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
                        {orderIdx >= 0 && (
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

        {/* 3. Main Vertical Time Grid */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns,
            height: totalHours * ROW_HEIGHT,
          }}
          className="relative"
        >
          {/* Sticky Left Time Axis */}
          <div className="sticky left-0 z-20 bg-white border-r border-slate-200">
            {hours.map((h) => (
              <div
                key={h}
                style={{ height: ROW_HEIGHT }}
                className="px-2 pt-1 text-[11px] font-mono text-slate-400 border-b border-slate-100"
              >
                {String(h).padStart(2, '0')}:00
              </div>
            ))}
          </div>

          {/* Day Columns */}
          {dates.map((dateStr) => {
            const segs = segmentsByDate.get(dateStr) ?? [];
            const remSegs = removedSegmentsByDate.get(dateStr) ?? [];

            return (
              <div
                key={dateStr}
                className="relative border-r border-slate-200 last:border-r-0"
              >
                {/* Hourly drop/click slots */}
                {hours.map((h) => (
                  <div
                    key={h}
                    style={{ height: ROW_HEIGHT }}
                    onClick={() => {
                      if (!readOnly) onEmptySlotClick(dateStr, h);
                    }}
                    onDragOver={(e) => {
                      if (!readOnly) e.preventDefault();
                    }}
                    onDrop={(e) => {
                      if (readOnly) return;
                      e.preventDefault();
                      const blockId = e.dataTransfer.getData('text/plain');
                      if (blockId) onMoveBlock(blockId, dateStr, h);
                    }}
                    title={
                      readOnly
                        ? 'Historical preview (read-only)'
                        : `Click to add block on ${dateStr} at ${String(h).padStart(2, '0')}:00 ${dispShort}`
                    }
                    className={`border-b border-slate-100 ${readOnly ? '' : 'hover:bg-blue-50/40 cursor-pointer'} transition-colors`}
                  />
                ))}

                {/* Removed Ghost Blocks (visible during History Diff Preview) */}
                {remSegs.map((seg) => {
                  const b = seg.block;
                  const top = ((seg.startMin - minHour * 60) / 60) * ROW_HEIGHT;
                  const height = Math.max(
                    26,
                    ((seg.endMin - seg.startMin) / 60) * ROW_HEIGHT - 3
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

                {/* Rendered Activity & Transition Blocks */}
                {segs.map((seg) => {
                  const b = seg.block;
                  const top = ((seg.startMin - minHour * 60) / 60) * ROW_HEIGHT;
                  const rawHeight = ((seg.endMin - seg.startMin) / 60) * ROW_HEIGHT - 3;
                  const height = Math.max(24, rawHeight);
                  const isEditing = !readOnly && editorTarget?.type === 'block' && editorTarget.id === b.id;
                  const diffBadge = blockDiffStatus.get(b.id);
                  const partPrefix =
                    seg.part === 'cont' ? '(cont.) ' : seg.part === 'start' ? '' : '';
                  const partSuffix = seg.part === 'start' ? ' → next day' : '';

                  if (b.kind === 'transition') {
                    const { from, to } = resolveTransitionEndpoints(project, blocks, hotels, b);
                    const durationMins = Math.max(1, Math.round((b.endUtc - b.startUtc) / 60000));
                    return (
                      <div
                        key={`${b.id}_${seg.part}_${seg.dateStr}`}
                        draggable={!readOnly}
                        onDragStart={(e) => {
                          if (!readOnly) e.dataTransfer.setData('text/plain', b.id);
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!readOnly) onSelectBlock(b, false);
                        }}
                        style={{ top: top + 1, height }}
                        className={`absolute left-2 right-2 rounded-lg border border-dashed px-2 py-0.5 ${readOnly ? '' : 'cursor-pointer'} overflow-hidden transition bg-indigo-50/85 ${
                          diffBadge === 'added'
                            ? 'border-emerald-500 ring-2 ring-emerald-500/40 bg-emerald-50/75 z-10'
                            : diffBadge === 'modified'
                              ? 'border-amber-500 ring-2 ring-amber-500/40 bg-amber-50/75 z-10'
                              : isEditing
                                ? 'border-blue-600 ring-2 ring-blue-500/35 z-10'
                                : 'border-indigo-400 hover:border-indigo-600'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <div className="flex items-center gap-1 min-w-0">
                            <ModeIcon mode={b.travelMode} />
                            <span className="text-[11px] font-semibold text-indigo-950 truncate">
                              {partPrefix}
                              {b.durationText || `${durationMins}m`}
                              {b.costEstimate ? ` · ${b.costEstimate}` : ''}
                              {partSuffix}
                            </span>
                          </div>
                          <div className="flex items-center gap-0.5 shrink-0">
                            {diffBadge && (
                              <span
                                className={`text-[10px] px-1 py-0.5 rounded font-semibold ${
                                  diffBadge === 'added'
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : 'bg-amber-100 text-amber-800'
                                }`}
                              >
                                {diffBadge === 'added' ? '+Added' : '~Edited'}
                              </span>
                            )}
                            <span className="text-[10px] font-mono text-indigo-700/80">
                              {formatMinutes(seg.startMin)}–{formatMinutes(seg.endMin)}
                            </span>
                            {!readOnly && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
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
                        {height >= 34 && (
                          <div className="text-[11px] text-indigo-800/90 truncate flex items-center gap-1">
                            <span className="truncate">{from.label}</span>
                            <ArrowRight className="w-3 h-3 shrink-0" />
                            <span className="truncate">{to.label}</span>
                          </div>
                        )}
                        {height > 66 && b.notes && (
                          <div className="text-[11px] text-indigo-900/75 truncate mt-0.5">
                            {b.notes}
                          </div>
                        )}
                      </div>
                    );
                  }

                  // Activity Block
                  const nodeKey = `blk:${b.id}`;
                  const orderIdx = selectedNodes.indexOf(nodeKey);
                  const borderAccent = CATEGORY_BORDER[b.category] ?? 'border-l-blue-500';
                  const startHome = utcMsToZonedParts(b.startUtc, project.homeTimezone);
                  const showHomeHint = displayTimezone !== project.homeTimezone;

                  return (
                    <div
                      key={`${b.id}_${seg.part}_${seg.dateStr}`}
                      draggable={!readOnly}
                      onDragStart={(e) => {
                        if (!readOnly) e.dataTransfer.setData('text/plain', b.id);
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (readOnly) return;
                        const additive =
                          multiSelectMode || e.shiftKey || e.metaKey || e.ctrlKey;
                        onSelectBlock(b, additive);
                      }}
                      style={{ top: top + 1, height }}
                      className={`absolute left-1.5 right-1.5 rounded-lg bg-white border border-l-4 ${borderAccent} px-2 py-1.5 ${readOnly ? '' : 'cursor-pointer'} overflow-hidden shadow-xs transition ${
                        diffBadge === 'added'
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
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[11px] font-mono text-slate-500 truncate">
                          {formatMinutes(seg.startMin)}–{formatMinutes(seg.endMin)} {dispShort}
                        </span>
                        <div className="flex items-center gap-1 shrink-0">
                          {diffBadge && (
                            <span
                              className={`text-[10px] px-1 py-0.5 rounded font-semibold ${
                                diffBadge === 'added'
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : 'bg-amber-100 text-amber-800'
                              }`}
                            >
                              {diffBadge === 'added' ? '+Added' : '~Edited'}
                            </span>
                          )}
                          {b.updatedBy === 'agent' && (
                            <span className="text-[10px] px-1 py-0.5 rounded bg-violet-100 text-violet-700 font-semibold">
                              MCP
                            </span>
                          )}
                          {orderIdx >= 0 && (
                            <span className="w-5 h-5 rounded-full bg-emerald-600 text-white text-xs font-bold flex items-center justify-center">
                              {orderIdx + 1}
                            </span>
                          )}
                          {!readOnly && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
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
                      <div className="text-xs font-semibold text-slate-900 truncate mt-0.5">
                        {partPrefix}
                        {b.topic}
                        {partSuffix}
                      </div>
                      {height > 54 && (
                        <div className="text-[11px] text-slate-500 truncate flex items-center gap-1 mt-0.5">
                          <MapPin className="w-3 h-3 shrink-0 text-slate-400" />
                          <span className="truncate">{b.location || 'No location set'}</span>
                        </div>
                      )}
                      {height > 74 && showHomeHint && (
                        <div className="text-[10px] text-blue-600/90 truncate mt-0.5">
                          Home TZ: {startHome.dateStr} {formatMinutes(startHome.minutes)}
                        </div>
                      )}
                    </div>
                  );
                })}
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
                      onClick={() => onAddHotelClick('end', dateStr)}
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
                    const isEditing = !readOnly && editorTarget?.type === 'hotel' && editorTarget.id === hotel.id;
                    const hDiff = hotelDiffStatus.get(hotel.id);
                    return (
                      <div
                        key={hotel.id}
                        onClick={(e) => {
                          if (readOnly) return;
                          const additive =
                            multiSelectMode || e.shiftKey || e.metaKey || e.ctrlKey;
                          onSelectHotel(hotel, additive);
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
                        {orderIdx >= 0 && (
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
  );
};
