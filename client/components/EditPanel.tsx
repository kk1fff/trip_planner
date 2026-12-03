import React, { useEffect, useMemo, useState } from 'react';
import { ExternalLink, History, MapPin, Plus, Search, Trash2 } from 'lucide-react';
import type {
  BlockCategory,
  DayHotel,
  HotelSlot,
  Project,
  TravelMode,
  TripBlock,
} from '../../shared/types';
import {
  COMMON_TIMEZONES,
  addDaysIso,
  buildGoogleMapsDirectionsUrl,
  buildGoogleMapsPlaceUrl,
  diffDaysIso,
  formatMinutes,
  formatNiceDate,
  getTimezoneShortName,
  ISO_DATE_RE,
  parseTimeToMinutes,
  resolveTransitionEndpoints,
  utcMsToZonedParts,
  zonedLocalToUtcMs,
} from '../../shared/timezone';
import { geocodeApi } from '../api';
import type { EditorTarget } from './ScheduleGrid';

interface EditPanelProps {
  project: Project;
  projectsCount: number;
  blocks: TripBlock[];
  hotels: DayHotel[];
  displayTimezone: string;
  tripRefMs: number;
  selectedNodes: string[];
  target: EditorTarget;
  onChangeTarget: (next: EditorTarget) => void;
  onCreateBlock: (input: {
    kind: 'activity' | 'transition';
    startUtc: number;
    endUtc: number;
    topic: string;
    location?: string;
    address?: string;
    lat?: number | null;
    lng?: number | null;
    category?: BlockCategory;
    travelMode?: TravelMode;
    durationText?: string;
    costEstimate?: string;
    notes?: string;
  }) => Promise<void>;
  onUpdateBlock: (
    blockId: string,
    patch: Partial<{
      startUtc: number;
      endUtc: number;
      topic: string;
      location: string;
      address: string;
      lat: number | null;
      lng: number | null;
      category: BlockCategory;
      travelMode: TravelMode;
      durationText: string;
      costEstimate: string;
      notes: string;
    }>
  ) => Promise<void>;
  onDeleteBlock: (blockId: string) => Promise<void>;
  onSaveHotel: (
    input: {
      slot: HotelSlot;
      localDate: string;
      localTimezone: string;
      localTime: string;
      name: string;
      location: string;
      address?: string;
      lat?: number | null;
      lng?: number | null;
      notes?: string;
    },
    applyToAllDays?: boolean
  ) => Promise<void>;
  onDeleteHotel: (hotelId: string) => Promise<void>;
  onUpdateProject: (patch: {
    name?: string;
    description?: string;
    homeTimezone?: string;
    dates?: string[];
  }) => Promise<void>;
  onDeleteProject: () => Promise<void>;
  onToggleMapNode: (nodeKey: string) => void;
  onOpenBlockHistory?: (block: TripBlock) => void;
  embedded?: boolean;
}

function buildTzOptions(currentTz: string) {
  return COMMON_TIMEZONES.some((t) => t.id === currentTz)
    ? COMMON_TIMEZONES
    : [{ id: currentTz, label: currentTz }, ...COMMON_TIMEZONES];
}

export const EditPanel: React.FC<EditPanelProps> = ({
  project,
  projectsCount,
  blocks,
  hotels,
  displayTimezone,
  tripRefMs,
  selectedNodes,
  target,
  onChangeTarget,
  onCreateBlock,
  onUpdateBlock,
  onDeleteBlock,
  onSaveHotel,
  onDeleteHotel,
  onUpdateProject,
  onDeleteProject,
  onToggleMapNode,
  onOpenBlockHistory,
  embedded = false,
}) => {
  const dispShort = getTimezoneShortName(displayTimezone, tripRefMs);
  const [geocoding, setGeocoding] = useState(false);
  const [geoMessage, setGeoMessage] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  // Project form state
  const [projName, setProjName] = useState(project.name);
  const [projDesc, setProjDesc] = useState(project.description);
  const [projTz, setProjTz] = useState(project.homeTimezone);
  const [newDateVal, setNewDateVal] = useState('');

  // Block form state
  const [kind, setKind] = useState<'activity' | 'transition'>('activity');
  const [startDate, setStartDate] = useState(project.dates[0] ?? '2026-05-14');
  const [startTime, setStartTime] = useState('09:00');
  const [endDate, setEndDate] = useState(project.dates[0] ?? '2026-05-14');
  const [endTime, setEndTime] = useState('10:30');
  const [topic, setTopic] = useState('');
  const [location, setLocation] = useState('');
  const [address, setAddress] = useState('');
  const [lat, setLat] = useState<number | null>(null);
  const [lng, setLng] = useState<number | null>(null);
  const [category, setCategory] = useState<BlockCategory>('activity');
  const [travelMode, setTravelMode] = useState<TravelMode>('transit');
  const [durationText, setDurationText] = useState('');
  const [costEstimate, setCostEstimate] = useState('');
  const [notes, setNotes] = useState('');

  // Hotel form state
  const [hotelName, setHotelName] = useState('');
  const [hotelLocation, setHotelLocation] = useState('');
  const [hotelTime, setHotelTime] = useState('');
  const [hotelTz, setHotelTz] = useState(project.homeTimezone);
  const [hotelLat, setHotelLat] = useState<number | null>(null);
  const [hotelLng, setHotelLng] = useState<number | null>(null);
  const [hotelNotes, setHotelNotes] = useState('');

  const activeBlock =
    target?.type === 'block' ? blocks.find((b) => b.id === target.id) ?? null : null;
  const activeHotel =
    target?.type === 'hotel' ? hotels.find((h) => h.id === target.id) ?? null : null;

  // Hydrate form ONLY when the target identity, displayTimezone, or the edited item's own updatedAt changes.
  // Never wipe unsaved typing when unrelated SSE updates (map clicks, other blocks, etc.) arrive!
  const hydrationKey = useMemo(() => {
    if (!target) return 'none';
    if (target.type === 'block') {
      return `block:${target.id}:${activeBlock?.updatedAt ?? ''}:${displayTimezone}`;
    }
    if (target.type === 'hotel') {
      return `hotel:${target.id}:${activeHotel?.updatedAt ?? ''}`;
    }
    if (target.type === 'project') {
      return `project:${project.id}:${project.updatedAt}`;
    }
    if (target.type === 'new-block') {
      return `new-block:${target.kind}:${target.dateStr}:${target.startMin}`;
    }
    return `new-hotel:${target.slot}:${target.localDate}`;
  }, [
    target,
    activeBlock?.updatedAt,
    activeHotel?.updatedAt,
    project.id,
    project.updatedAt,
    displayTimezone,
  ]);

  useEffect(() => {
    setGeoMessage(null);
    setFormError(null);
    if (!target) return;

    if (target.type === 'project') {
      setProjName(project.name);
      setProjDesc(project.description);
      setProjTz(project.homeTimezone);
      const last = project.dates[project.dates.length - 1];
      setNewDateVal(last ? addDaysIso(last, 1) : '');
      return;
    }

    if (target.type === 'new-block') {
      const defaultDur = target.kind === 'transition' ? 45 : 90;
      const endTotalMin = target.startMin + defaultDur;
      const endDayOffset = Math.floor(endTotalMin / 1440);
      const endMinInDay = endTotalMin - endDayOffset * 1440;
      setKind(target.kind);
      setStartDate(target.dateStr);
      setStartTime(formatMinutes(target.startMin));
      setEndDate(endDayOffset > 0 ? addDaysIso(target.dateStr, endDayOffset) : target.dateStr);
      setEndTime(formatMinutes(endMinInDay));
      setTopic('');
      setLocation('');
      setAddress('');
      setLat(null);
      setLng(null);
      setCategory('activity');
      setTravelMode('transit');
      setDurationText(target.kind === 'transition' ? '45 min' : '');
      setCostEstimate('');
      setNotes('');
      return;
    }

    if (target.type === 'block' && activeBlock) {
      const s = utcMsToZonedParts(activeBlock.startUtc, displayTimezone);
      const e = utcMsToZonedParts(activeBlock.endUtc, displayTimezone);
      setKind(activeBlock.kind);
      setStartDate(s.dateStr);
      setStartTime(formatMinutes(s.minutes));
      setEndDate(e.dateStr);
      setEndTime(formatMinutes(e.minutes));
      setTopic(activeBlock.topic);
      setLocation(activeBlock.location);
      setAddress(activeBlock.address);
      setLat(activeBlock.lat);
      setLng(activeBlock.lng);
      setCategory(activeBlock.category);
      setTravelMode(activeBlock.travelMode);
      setDurationText(activeBlock.durationText);
      setCostEstimate(activeBlock.costEstimate);
      setNotes(activeBlock.notes);
      return;
    }

    if (target.type === 'new-hotel') {
      setHotelName('');
      setHotelLocation('');
      setHotelTime('');
      setHotelTz(project.homeTimezone);
      setHotelLat(null);
      setHotelLng(null);
      setHotelNotes('');
      return;
    }

    if (target.type === 'hotel' && activeHotel) {
      setHotelName(activeHotel.name);
      setHotelLocation(activeHotel.location);
      setHotelTime(activeHotel.localTime);
      setHotelTz(activeHotel.localTimezone);
      setHotelLat(activeHotel.lat);
      setHotelLng(activeHotel.lng);
      setHotelNotes(activeHotel.notes);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrationKey]);

  const handleGeocode = async (
    query: string,
    onFound: (r: { lat: number; lng: number; displayName: string }) => void
  ) => {
    if (!query.trim()) return;
    setGeocoding(true);
    setGeoMessage(null);
    try {
      const results = await geocodeApi(query);
      if (results.length > 0) {
        onFound(results[0]);
        setGeoMessage(`Pinned: ${results[0].lat.toFixed(4)}, ${results[0].lng.toFixed(4)}`);
      } else {
        setGeoMessage('No map match found — try adding city name.');
      }
    } catch {
      setGeoMessage('Geocoding unavailable right now.');
    } finally {
      setGeocoding(false);
    }
  };

  const computeUtcRange = (sDate: string, sStr: string, eDate: string, eStr: string) => {
    if (!sDate || !sStr || !eDate || !eStr) {
      throw new Error('Start date, start time, end date, and end time are required.');
    }
    const sMin = parseTimeToMinutes(sStr);
    const eMin = parseTimeToMinutes(eStr);
    const startUtc = zonedLocalToUtcMs(sDate, sMin, displayTimezone);
    const endUtc = zonedLocalToUtcMs(eDate, eMin, displayTimezone);
    if (endUtc <= startUtc) {
      throw new Error('End date & time must be after Start date & time.');
    }
    return { startUtc, endUtc };
  };

  const cardShellClass = embedded
    ? 'bg-white'
    : 'bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xs';

  if (
    !target ||
    (target.type === 'block' && !activeBlock) ||
    (target.type === 'hotel' && !activeHotel)
  ) {
    return (
      <div
        className={
          embedded
            ? 'p-4 text-xs text-slate-500 bg-white'
            : 'bg-white border border-slate-200 rounded-xl p-4 shadow-xs text-xs text-slate-500'
        }
      >
        {!embedded && <div className="font-semibold text-sm text-slate-900 mb-1">Edit Interface</div>}
        Click any activity block, transition block, Start/End hotel strip, or empty time slot in the
        schedule to add, edit, or delete details.
      </div>
    );
  }

  // 1. Project Settings
  if (target.type === 'project') {
    const projTzOptions = buildTzOptions(projTz);
    return (
      <div className={cardShellClass}>
        {!embedded && (
          <div className="px-3.5 py-2.5 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">Project Settings</h3>
            <span className="text-[11px] font-mono text-slate-400">{project.id}</span>
          </div>
        )}
        <form
          className="p-3 space-y-2.5 text-xs"
          onSubmit={async (e) => {
            e.preventDefault();
            setFormError(null);
            await onUpdateProject({
              name: projName,
              description: projDesc,
              homeTimezone: projTz,
            });
          }}
        >
          <div className="editor-grid-two">
            <div>
              <label className="block text-slate-500 mb-1">Trip Name</label>
              <input
                type="text"
                required
                value={projName}
                onChange={(e) => setProjName(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Destination / Home Timezone</label>
              <select
                value={projTz}
                onChange={(e) => setProjTz(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs bg-white"
              >
                {projTzOptions.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="editor-grid-two">
            <div>
              <label className="block text-slate-500 mb-1">Description</label>
              <textarea
                rows={2}
                value={projDesc}
                onChange={(e) => setProjDesc(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Add Specific Date Column</label>
              <div className="flex gap-1.5">
                <input
                  type="date"
                  value={newDateVal}
                  onChange={(e) => setNewDateVal(e.target.value)}
                  className="flex-1 min-w-0 px-2 py-1.5 rounded-lg border border-slate-300 text-xs"
                />
                <button
                  type="button"
                  onClick={async () => {
                    if (newDateVal) {
                      await onUpdateProject({ dates: [...project.dates, newDateVal] });
                    }
                  }}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-100 border border-slate-300 text-slate-700 font-medium hover:bg-slate-200 cursor-pointer shrink-0"
                >
                  + Add Date
                </button>
              </div>
            </div>
          </div>
          <div className="flex items-center justify-between pt-1">
            <button
              type="submit"
              className="px-3 py-1.5 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 cursor-pointer"
            >
              Save Settings
            </button>
            {projectsCount > 1 && (
              <button
                type="button"
                onClick={() => onDeleteProject()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-200 text-rose-600 hover:bg-rose-50 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Delete Project
              </button>
            )}
          </div>
        </form>
      </div>
    );
  }

  // 2. Day Start / End Hotel Editor
  if (target.type === 'new-hotel' || (target.type === 'hotel' && activeHotel)) {
    const slot: HotelSlot = activeHotel
      ? activeHotel.slot
      : target.type === 'new-hotel'
        ? target.slot
        : 'start';
    const localDate = activeHotel
      ? activeHotel.localDate
      : target.type === 'new-hotel'
        ? target.localDate
        : project.dates[0];
    const hotelTzOptions = buildTzOptions(hotelTz);

    const buildPayload = () => ({
      slot,
      localDate,
      localTimezone: hotelTz,
      localTime: hotelTime,
      name: hotelName.trim(),
      location: hotelLocation.trim() || hotelName.trim(),
      lat: hotelLat,
      lng: hotelLng,
      notes: hotelNotes,
    });

    return (
      <div className={cardShellClass}>
        {!embedded && (
          <div className="px-3.5 py-2.5 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">
              {slot === 'start' ? 'Morning Start Location (Hotel)' : 'Evening End Location (Hotel)'}
            </h3>
            <span className="text-xs text-slate-500">{formatNiceDate(localDate)}</span>
          </div>
        )}
        <form
          className="p-3 space-y-2.5 text-xs"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!hotelName.trim()) {
              setFormError('Hotel name is required.');
              return;
            }
            setFormError(null);
            await onSaveHotel(buildPayload(), false);
          }}
        >
          <p className="text-slate-500 m-0">
            Optional lodging anchor for {formatNiceDate(localDate)}. Can differ across days or
            between morning departure and evening arrival.
          </p>
          {formError && (
            <div className="p-2 rounded-lg bg-rose-50 border border-rose-200 text-rose-700">
              {formError}
            </div>
          )}
          <div className="editor-grid-two">
            <div>
              <label className="block text-slate-500 mb-1">Hotel / Place Name</label>
              <input
                type="text"
                required
                value={hotelName}
                onChange={(e) => setHotelName(e.target.value)}
                placeholder="e.g. Shinjuku Granbell Hotel"
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Location / Address</label>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={hotelLocation}
                  onChange={(e) => setHotelLocation(e.target.value)}
                  placeholder="City / address for map pin"
                  className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs"
                />
                <button
                  type="button"
                  disabled={geocoding}
                  onClick={() =>
                    handleGeocode(hotelLocation || hotelName, (r) => {
                      setHotelLat(r.lat);
                      setHotelLng(r.lng);
                      if (!hotelLocation.trim()) setHotelLocation(r.displayName);
                    })
                  }
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 border border-slate-300 text-slate-700 hover:bg-slate-200 cursor-pointer shrink-0"
                >
                  <Search className="w-3 h-3" />
                  {geocoding ? '...' : 'Locate'}
                </button>
              </div>
              {geoMessage && <div className="text-[11px] text-emerald-600 mt-1">{geoMessage}</div>}
            </div>
          </div>
          <div className="editor-grid-two">
            <div>
              <label className="block text-slate-500 mb-1">
                {slot === 'start' ? 'Departure Time (optional)' : 'Arrival Time (optional)'}
              </label>
              <input
                type="time"
                value={hotelTime}
                onChange={(e) => setHotelTime(e.target.value)}
                className="w-full px-2 py-1.5 rounded-lg border border-slate-300 text-xs"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Hotel Local Timezone</label>
              <select
                value={hotelTz}
                onChange={(e) => setHotelTz(e.target.value)}
                className="w-full px-2 py-1.5 rounded-lg border border-slate-300 text-xs bg-white"
              >
                {hotelTzOptions.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div>
            <label className="block text-slate-500 mb-1">Notes (check-in/out, luggage)</label>
            <textarea
              rows={2}
              value={hotelNotes}
              onChange={(e) => setHotelNotes(e.target.value)}
              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1">
            <div className="flex items-center gap-1.5">
              <button
                type="submit"
                className="px-3 py-1.5 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 cursor-pointer"
              >
                Save Hotel
              </button>
              <button
                type="button"
                onClick={async () => {
                  if (!hotelName.trim()) {
                    setFormError('Hotel name is required.');
                    return;
                  }
                  setFormError(null);
                  await onSaveHotel(buildPayload(), true);
                }}
                className="px-2.5 py-1.5 rounded-lg bg-slate-100 border border-slate-300 text-slate-700 font-medium hover:bg-slate-200 cursor-pointer"
              >
                Apply to All Days
              </button>
            </div>
            {activeHotel && (
              <button
                type="button"
                onClick={() => onDeleteHotel(activeHotel.id)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-200 text-rose-600 hover:bg-rose-50 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Remove
              </button>
            )}
          </div>
        </form>
      </div>
    );
  }

  // 3. Add New Block OR Edit Existing Block (Activity / Transition)
  const isNew = target.type === 'new-block';
  const isTransition = kind === 'transition';

  const transitionEndpoints =
    !isNew && activeBlock && activeBlock.kind === 'transition'
      ? resolveTransitionEndpoints(project, blocks, hotels, activeBlock)
      : null;

  const transitionGmapsUrl =
    transitionEndpoints &&
    transitionEndpoints.from.location &&
    transitionEndpoints.to.location
      ? buildGoogleMapsDirectionsUrl({
          origin: transitionEndpoints.from.location,
          destination: transitionEndpoints.to.location,
          mode: travelMode,
        })
      : null;

  const handleSubmitBlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    let range: { startUtc: number; endUtc: number };
    try {
      range = computeUtcRange(startDate, startTime, endDate, endTime);
    } catch (err) {
      setFormError((err as Error).message);
      return;
    }

    if (isNew) {
      await onCreateBlock({
        kind,
        startUtc: range.startUtc,
        endUtc: range.endUtc,
        topic: topic.trim() || (isTransition ? 'Transition' : 'New Activity'),
        location: isTransition ? '' : location.trim(),
        address: isTransition ? '' : address.trim(),
        lat: isTransition ? null : lat,
        lng: isTransition ? null : lng,
        category,
        travelMode,
        durationText,
        costEstimate,
        notes,
      });
    } else if (activeBlock) {
      await onUpdateBlock(activeBlock.id, {
        startUtc: range.startUtc,
        endUtc: range.endUtc,
        topic: topic.trim() || activeBlock.topic,
        location: location.trim(),
        address: address.trim(),
        lat,
        lng,
        category,
        travelMode,
        durationText,
        costEstimate,
        notes,
      });
    }
  };

  return (
    <div className={cardShellClass}>
      {!embedded && (
        <div className="px-3.5 py-2.5 border-b border-slate-200 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-slate-900 leading-tight">
              {isNew
                ? isTransition
                  ? 'Add Transition Block'
                  : 'Add Activity Block'
                : isTransition
                  ? 'Edit Transition Block'
                  : 'Edit Activity Block'}
            </h3>
            {!isNew && activeBlock && (
              <div className="text-[11px] text-slate-500">
                Last edited by{' '}
                <span className={activeBlock.updatedBy === 'agent' ? 'text-violet-700 font-medium' : 'text-slate-700 font-medium'}>
                  {activeBlock.updatedBy === 'agent' ? 'MCP Agent' : 'You'}
                </span>
              </div>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {!isNew && activeBlock && onOpenBlockHistory && (
              <button
                type="button"
                data-testid="block-history-btn"
                onClick={() => onOpenBlockHistory(activeBlock)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium bg-slate-100 border border-slate-200 text-slate-700 hover:border-blue-500 hover:text-blue-700 cursor-pointer"
              >
                <History className="w-3 h-3" />
                History
              </button>
            )}
            <span className="text-xs text-slate-500">
              {formatNiceDate(startDate)} ({dispShort})
            </span>
          </div>
        </div>
      )}

      <form className="p-3 space-y-2.5 text-xs" onSubmit={handleSubmitBlock}>
        {formError && (
          <div className="p-2 rounded-lg bg-rose-50 border border-rose-200 text-rose-700">
            {formError}
          </div>
        )}

        {isNew && (
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => setKind('activity')}
              className={`py-1.5 rounded-lg font-medium border cursor-pointer ${
                !isTransition
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-slate-50 text-slate-700 border-slate-200'
              }`}
            >
              Activity Block
            </button>
            <button
              type="button"
              onClick={() => setKind('transition')}
              className={`py-1.5 rounded-lg font-medium border cursor-pointer ${
                isTransition
                  ? 'bg-indigo-600 text-white border-indigo-600'
                  : 'bg-slate-50 text-slate-700 border-slate-200'
              }`}
            >
              Transition Block
            </button>
          </div>
        )}

        {/* Transition Auto-Pulled From & To */}
        {isTransition && (
          <div className="rounded-lg border border-dashed border-indigo-300 bg-indigo-50/60 p-2.5 space-y-1.5">
            {transitionEndpoints ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-indigo-700/80">
                    From ({transitionEndpoints.from.source}):
                  </span>
                  <span className="font-semibold text-indigo-950 truncate">
                    {transitionEndpoints.from.label}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-indigo-700/80">To ({transitionEndpoints.to.source}):</span>
                  <span className="font-semibold text-indigo-950 truncate">
                    {transitionEndpoints.to.label}
                  </span>
                </div>
                {transitionGmapsUrl && (
                  <div className="pt-1 flex justify-end">
                    <a
                      href={transitionGmapsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-600 text-white font-medium hover:bg-indigo-700 no-underline"
                    >
                      Open Transition in Google Maps
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                )}
              </>
            ) : (
              <div className="text-indigo-800">
                From &amp; To will be pulled automatically from the previous and next blocks (or the
                day’s Start/End hotel).
              </div>
            )}
          </div>
        )}

        {/* Topic + Start & End Date/Time (container-query responsive to schedule width) */}
        <div className="editor-grid-top">
          <div>
            <label className="block text-slate-500 mb-1">
              {isTransition ? 'Label (optional)' : 'Main Topic'}
            </label>
            <input
              type="text"
              required={!isTransition}
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder={
                isTransition
                  ? 'e.g. Asakusa → Tsukiji Subway'
                  : 'e.g. Senso-ji Temple & Nakamise'
              }
              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs font-medium text-slate-900"
            />
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-2 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-slate-700 text-xs">Start ({dispShort})</span>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <label className="block text-slate-500 mb-1">Start Date</label>
                <input
                  type="date"
                  required
                  data-testid="edit-start-date"
                  value={startDate}
                  onChange={(e) => {
                    const nextStart = e.target.value;
                    if (
                      ISO_DATE_RE.test(nextStart) &&
                      ISO_DATE_RE.test(startDate) &&
                      ISO_DATE_RE.test(endDate)
                    ) {
                      try {
                        const spanDays = Math.max(0, diffDaysIso(startDate, endDate));
                        setEndDate(addDaysIso(nextStart, spanDays));
                      } catch {
                        // ignore intermediate/out-of-range calendar dates while typing
                      }
                    }
                    setStartDate(nextStart);
                  }}
                  className="w-full px-1.5 py-1 rounded-lg border border-slate-300 bg-white text-xs"
                />
              </div>
              <div>
                <label className="block text-slate-500 mb-1">Start Time</label>
                <input
                  type="time"
                  required
                  data-testid="edit-start-time"
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                  className="w-full px-1.5 py-1 rounded-lg border border-slate-300 bg-white text-xs"
                />
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-2 space-y-1.5">
            <div className="flex items-center justify-between gap-1">
              <span className="font-semibold text-slate-700 text-xs">End ({dispShort})</span>
              {(() => {
                if (!ISO_DATE_RE.test(startDate) || !ISO_DATE_RE.test(endDate)) return null;
                try {
                  const spanDays = diffDaysIso(startDate, endDate);
                  const spansMidnight =
                    spanDays > 1 || (spanDays === 1 && endTime !== '00:00');
                  return spansMidnight ? (
                    <span
                      data-testid="cross-day-badge"
                      className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 font-semibold text-[11px]"
                    >
                      Spans across midnight
                    </span>
                  ) : null;
                } catch {
                  return null;
                }
              })()}
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <label className="block text-slate-500 mb-1">End Date</label>
                <input
                  type="date"
                  required
                  data-testid="edit-end-date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  className="w-full px-1.5 py-1 rounded-lg border border-slate-300 bg-white text-xs"
                />
              </div>
              <div>
                <label className="block text-slate-500 mb-1">End Time</label>
                <input
                  type="time"
                  required
                  data-testid="edit-end-time"
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                  className="w-full px-1.5 py-1 rounded-lg border border-slate-300 bg-white text-xs"
                />
              </div>
            </div>
          </div>
        </div>

        {isTransition ? (
          <>
            <div className="editor-grid-three">
              <div>
                <label className="block text-slate-500 mb-1">Mode</label>
                <select
                  value={travelMode}
                  onChange={(e) => setTravelMode(e.target.value as TravelMode)}
                  className="w-full px-2 py-1.5 rounded-lg border border-slate-300 text-xs bg-white"
                >
                  <option value="transit">Transit</option>
                  <option value="walking">Walking</option>
                  <option value="driving">Driving / Taxi</option>
                  <option value="bicycling">Bicycling</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-500 mb-1">Duration</label>
                <input
                  type="text"
                  value={durationText}
                  onChange={(e) => setDurationText(e.target.value)}
                  placeholder="24 min"
                  className="w-full px-2 py-1.5 rounded-lg border border-slate-300 text-xs"
                />
              </div>
              <div>
                <label className="block text-slate-500 mb-1">Est. Cost</label>
                <input
                  type="text"
                  value={costEstimate}
                  onChange={(e) => setCostEstimate(e.target.value)}
                  placeholder="¥220"
                  className="w-full px-2 py-1.5 rounded-lg border border-slate-300 text-xs"
                />
              </div>
            </div>
            <div>
              <label className="block text-slate-500 mb-1">
                How This Transition Works (line, exits, steps)
              </label>
              <textarea
                rows={3}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Describe train line, station exit, transfer steps, or ask your MCP agent to research this transition..."
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs"
              />
            </div>
          </>
        ) : (
          <>
            <div className="editor-grid-meta">
              <div>
                <label className="block text-slate-500 mb-1">Location</label>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={location}
                    onChange={(e) => setLocation(e.target.value)}
                    placeholder="Place name & city"
                    className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs"
                  />
                  <button
                    type="button"
                    disabled={geocoding}
                    onClick={() =>
                      handleGeocode(location || topic, (r) => {
                        setLat(r.lat);
                        setLng(r.lng);
                        setAddress(r.displayName);
                      })
                    }
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 border border-slate-300 text-slate-700 hover:bg-slate-200 cursor-pointer shrink-0"
                  >
                    <MapPin className="w-3 h-3" />
                    {geocoding ? '...' : 'Locate'}
                  </button>
                  {location.trim() && (
                    <a
                      href={buildGoogleMapsPlaceUrl(address || location)}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="Open place in Google Maps"
                      className="inline-flex items-center px-2 py-1.5 rounded-lg bg-slate-100 border border-slate-300 text-slate-700 hover:text-blue-600 no-underline shrink-0"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  )}
                </div>
                {geoMessage && <div className="text-[11px] text-emerald-600 mt-1">{geoMessage}</div>}
                {lat !== null && lng !== null && !geoMessage && (
                  <div className="text-[11px] text-slate-400 mt-0.5 font-mono">
                    Coords: {lat.toFixed(4)}, {lng.toFixed(4)}
                  </div>
                )}
              </div>
              <div>
                <label className="block text-slate-500 mb-1">Category</label>
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value as BlockCategory)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs bg-white"
                >
                  <option value="sightseeing">Sightseeing</option>
                  <option value="food">Food &amp; Dining</option>
                  <option value="activity">Activity</option>
                  <option value="hotel">Hotel / Rest</option>
                  <option value="other">Other</option>
                </select>
              </div>
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Notes &amp; Agent Details</label>
              <textarea
                rows={2}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Opening hours, ticket notes, tips..."
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs"
              />
            </div>
          </>
        )}

        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1 border-t border-slate-100">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="submit"
              className="px-3 py-1.5 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 cursor-pointer"
            >
              {isNew ? (isTransition ? 'Add Transition' : 'Add Activity') : 'Save Changes'}
            </button>

            {!isNew && activeBlock && activeBlock.kind === 'activity' && (
              <>
                <button
                  type="button"
                  onClick={() => onToggleMapNode(`blk:${activeBlock.id}`)}
                  className="px-2 py-1.5 rounded-lg border border-slate-300 bg-slate-50 text-slate-700 hover:border-emerald-500 cursor-pointer"
                >
                  {selectedNodes.includes(`blk:${activeBlock.id}`)
                    ? `Map #${selectedNodes.indexOf(`blk:${activeBlock.id}`) + 1}`
                    : '+ Map Order'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const eParts = utcMsToZonedParts(activeBlock.endUtc, displayTimezone);
                    onChangeTarget({
                      type: 'new-block',
                      kind: 'transition',
                      dateStr: eParts.dateStr,
                      startMin: eParts.minutes,
                    });
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-dashed border-indigo-400 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  Transition After
                </button>
              </>
            )}

            {embedded && !isNew && activeBlock && onOpenBlockHistory && (
              <button
                type="button"
                data-testid="block-history-btn"
                onClick={() => onOpenBlockHistory(activeBlock)}
                className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-medium bg-slate-100 border border-slate-200 text-slate-700 hover:border-blue-500 hover:text-blue-700 cursor-pointer"
              >
                <History className="w-3 h-3" />
                Block History
              </button>
            )}
          </div>

          {!isNew && activeBlock && (
            <button
              type="button"
              onClick={() => onDeleteBlock(activeBlock.id)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-200 text-rose-600 hover:bg-rose-50 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Delete
            </button>
          )}
        </div>
      </form>
    </div>
  );
};
