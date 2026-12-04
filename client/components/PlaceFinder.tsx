import React, { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Eye, MapPinned, Minus, Plus, Search, Star, Undo2, X } from 'lucide-react';
import type { DayHotel, Project, TripBlock } from '../../shared/types';
import { formatMinutes, formatNiceDate, utcMsToZonedParts } from '../../shared/timezone';
import { geocodeApi } from '../api';
import { computeDayFits, type DayFit, type DraftPlacement, type MapCandidate } from '../candidate';

interface Props {
  project: Project;
  blocks: TripBlock[];
  hotels: DayHotel[];
  displayTimezone: string;
  candidate: MapCandidate | null;
  /** Unsaved draft block currently previewed in the schedule, if any. */
  draft: DraftPlacement | null;
  focusedDate: string | null;
  onCandidate: (c: MapCandidate | null) => void;
  /** Show this day on the map (selects its stops, draws links to the candidate's neighbours). */
  onFocusDay: (fit: DayFit | null) => void;
  /** Put (or move) a draft block on that day; nothing is saved yet. */
  onDraft: (fit: DayFit, candidate: MapCandidate) => void;
  onNudgeDraft: (deltaMin: number) => void;
  onResizeDraft: (deltaMin: number) => void;
  onKeep: () => Promise<void>;
  /** Discard the draft and return to the search state (query and candidate are kept). */
  onRevert: () => void;
  onClose: () => void;
}

const StepBtn: React.FC<{ label: string; onClick: () => void; children: React.ReactNode }> = ({
  label,
  onClick,
  children,
}) => (
  <button
    type="button"
    title={label}
    aria-label={label}
    onClick={onClick}
    className="inline-flex items-center justify-center w-6 h-6 rounded bg-white/15 hover:bg-white/25 cursor-pointer border-0 text-white"
  >
    {children}
  </button>
);

/** MOCK reverse flow: start from a place, then see which day it fits best. */
export const PlaceFinder: React.FC<Props> = ({
  project,
  blocks,
  hotels,
  displayTimezone,
  candidate,
  draft,
  focusedDate,
  onCandidate,
  onFocusDay,
  onDraft,
  onNudgeDraft,
  onResizeDraft,
  onKeep,
  onRevert,
  onClose,
}) => {
  const [keeping, setKeeping] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Array<{ lat: number; lng: number; displayName: string }>>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [folded, setFolded] = useState(false);

  const fits = useMemo(
    () =>
      candidate && candidate.source === 'finder'
        ? computeDayFits(candidate, blocks, hotels, project.dates, displayTimezone)
        : [],
    [candidate, blocks, hotels, project.dates, displayTimezone]
  );

  const search = async () => {
    if (!query.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await geocodeApi(query);
      const seen = new Set<string>();
      const uniq = r.filter((x) => (seen.has(x.displayName) ? false : (seen.add(x.displayName), true)));
      setResults(uniq.slice(0, 5));
      if (uniq.length === 0) setMsg('No match — try adding the city name.');
      else if (uniq.length === 1) pick(uniq[0]);
    } catch {
      setMsg('Search unavailable right now.');
    } finally {
      setBusy(false);
    }
  };

  const pick = (r: { lat: number; lng: number; displayName: string }) => {
    setResults([]);
    onFocusDay(null);
    onCandidate({
      lat: r.lat,
      lng: r.lng,
      label: query.trim() || r.displayName.split(',')[0],
      address: r.displayName,
      source: 'finder',
    });
  };

  const range = (startUtc: number, endUtc: number) => {
    const s = utcMsToZonedParts(startUtc, displayTimezone);
    const e = utcMsToZonedParts(endUtc, displayTimezone);
    return `${formatMinutes(s.minutes)}–${formatMinutes(e.minutes)}`;
  };
  const timeRange = (f: DayFit) => range(f.suggestStartUtc, f.suggestEndUtc);

  return (
    <div
      data-testid="place-finder"
      className="absolute top-11 right-2 z-50 w-[372px] max-w-[calc(100%-1rem)] max-h-[calc(100%-56px)] flex flex-col rounded-xl border border-violet-200 bg-white shadow-xl text-xs overflow-hidden"
    >
      <div
        className={`flex items-center justify-between gap-2 px-3 py-2 bg-violet-50 ${
          folded ? '' : 'border-b border-violet-200'
        }`}
      >
        <button
          type="button"
          data-testid="finder-fold-btn"
          aria-expanded={!folded}
          aria-label={folded ? 'Expand finder' : 'Fold finder'}
          onClick={() => setFolded((v) => !v)}
          className="flex items-center gap-1.5 min-w-0 flex-1 text-left font-semibold text-violet-900 cursor-pointer bg-transparent border-0 p-0 text-xs"
        >
          <MapPinned className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">
            {folded && candidate && candidate.source === 'finder'
              ? `Candidate: ${candidate.label}`
              : 'Find a day for a place'}
          </span>
          {folded ? (
            <ChevronDown className="w-3.5 h-3.5 shrink-0 ml-auto" />
          ) : (
            <ChevronUp className="w-3.5 h-3.5 shrink-0 ml-auto" />
          )}
        </button>
        <button
          type="button"
          aria-label="Close finder"
          onClick={onClose}
          className="p-0.5 text-violet-700 hover:text-violet-900 cursor-pointer bg-transparent border-0"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {draft && (
        <div data-testid="draft-bar" className="px-3 py-2.5 bg-violet-600 text-white space-y-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="px-1.5 py-0.5 rounded bg-white/20 font-bold tracking-wide text-[10px] leading-none shrink-0">
              DRAFT
            </span>
            <span className="font-semibold truncate">{draft.label}</span>
          </div>

          <div className="flex items-center gap-2 whitespace-nowrap">
            <span className="text-violet-100">{formatNiceDate(draft.fit.dateStr)}</span>
            <span className="font-mono text-white font-semibold">
              {range(draft.startUtc, draft.endUtc)}
            </span>
          </div>

          <div className="flex items-center gap-1 whitespace-nowrap">
            <span className="text-[10px] uppercase tracking-wide text-violet-100 mr-0.5">Shift</span>
            <StepBtn label="15 min earlier" onClick={() => onNudgeDraft(-15)}>
              <Minus className="w-3 h-3" />
            </StepBtn>
            <StepBtn label="15 min later" onClick={() => onNudgeDraft(15)}>
              <Plus className="w-3 h-3" />
            </StepBtn>
            <span className="text-[10px] uppercase tracking-wide text-violet-100 ml-3 mr-0.5">Length</span>
            <StepBtn label="15 min shorter" onClick={() => onResizeDraft(-15)}>
              <Minus className="w-3 h-3" />
            </StepBtn>
            <StepBtn label="15 min longer" onClick={() => onResizeDraft(15)}>
              <Plus className="w-3 h-3" />
            </StepBtn>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="draft-keep-btn"
              disabled={keeping}
              onClick={async () => {
                setKeeping(true);
                try {
                  await onKeep();
                } finally {
                  setKeeping(false);
                }
              }}
              className="inline-flex items-center justify-center gap-1 h-7 px-3 rounded-md bg-white text-violet-700 font-semibold whitespace-nowrap hover:bg-violet-50 cursor-pointer border-0 disabled:opacity-60"
            >
              <Check className="w-3 h-3" />
              {keeping ? 'Saving…' : 'Keep & save'}
            </button>
            <button
              type="button"
              data-testid="draft-revert-btn"
              onClick={onRevert}
              className="inline-flex items-center justify-center gap-1 h-7 px-3 rounded-md bg-white/15 text-white font-medium whitespace-nowrap hover:bg-white/25 cursor-pointer border-0"
            >
              <Undo2 className="w-3 h-3" />
              Revert
            </button>
            <span className="ml-auto text-[10px] leading-tight text-violet-100 text-right whitespace-nowrap">
              Editing locked
              <br />
              until you choose
            </span>
          </div>
        </div>
      )}

      <div className={`p-3 space-y-2 overflow-y-auto ${folded ? 'hidden' : ''}`}>
        <form
          className="flex gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            void search();
          }}
        >
          <input
            data-testid="finder-query"
            value={query}
            disabled={Boolean(draft)}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Place name or address, e.g. Tsukiji Market"
            className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs"
          />
          <button
            type="submit"
            disabled={busy || Boolean(draft)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-violet-600 text-white font-medium hover:bg-violet-700 cursor-pointer shrink-0 disabled:opacity-60"
          >
            <Search className="w-3 h-3" />
            {busy ? '…' : 'Find'}
          </button>
        </form>
        {msg && <div className="text-rose-600">{msg}</div>}

        {results.length > 1 && (
          <ul className="m-0 p-0 list-none rounded-lg border border-slate-200 divide-y divide-slate-100">
            {results.map((r, i) => (
              <li key={i}>
                <button
                  type="button"
                  onClick={() => pick(r)}
                  className="w-full text-left px-2 py-1.5 hover:bg-violet-50 cursor-pointer bg-transparent border-0 text-xs text-slate-700"
                >
                  {r.displayName}
                </button>
              </li>
            ))}
          </ul>
        )}

        {!candidate && results.length === 0 && (
          <p className="m-0 text-slate-500">
            Search a place to pin it on the map. Keep using the schedule and map as usual — pick
            days or blocks to see how it fits.
          </p>
        )}

        {candidate && candidate.source === 'finder' && (
          <>
            <div className="flex items-start gap-1.5 rounded-lg bg-violet-50 border border-violet-200 p-2">
              <Star className="w-3.5 h-3.5 text-violet-600 mt-0.5 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="font-semibold text-violet-950 truncate">{candidate.label}</div>
                <div className="text-violet-800/80 truncate">{candidate.address}</div>
              </div>
              <button
                type="button"
                disabled={Boolean(draft)}
                onClick={() => {
                  onFocusDay(null);
                  onCandidate(null);
                }}
                className="text-violet-700 hover:underline cursor-pointer bg-transparent border-0 text-xs disabled:opacity-40 disabled:no-underline disabled:cursor-not-allowed"
              >
                Clear
              </button>
            </div>

            <div className="font-semibold text-slate-700 whitespace-nowrap">
              Best days (least detour first)
              {draft && <span className="ml-1 font-normal text-slate-400">· pick another to move</span>}
            </div>
            <ol className="m-0 p-0 list-none space-y-1.5">
              {fits.map((f, i) => {
                const active = focusedDate === f.dateStr;
                const tight = !f.empty && f.gapMin < 45;
                return (
                  <li
                    key={f.dateStr}
                    data-testid="day-fit"
                    onClick={() => onFocusDay(active ? null : f)}
                    className={`rounded-lg border p-2 cursor-pointer ${
                      active
                        ? 'border-violet-500 bg-violet-50'
                        : 'border-slate-200 hover:border-violet-300 bg-white'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 whitespace-nowrap">
                      <div className="flex items-center gap-1.5 min-w-0">
                        {i === 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 font-semibold text-[10px] leading-none shrink-0">
                            BEST
                          </span>
                        )}
                        <span className="font-semibold text-slate-900 truncate">
                          {formatNiceDate(f.dateStr)}
                        </span>
                      </div>
                      <span className="text-slate-500 shrink-0">
                        {f.empty ? 'open day' : `+${f.extraKm.toFixed(1)} km`}
                      </span>
                    </div>
                    <div
                      className="text-slate-500 mt-0.5 truncate"
                      title={
                        f.empty
                          ? undefined
                          : [f.prevLabel, f.nextLabel].filter(Boolean).join(' → ')
                      }
                    >
                      {f.empty
                        ? 'No stops yet — nothing to route around'
                        : f.prevLabel && f.nextLabel
                          ? `Between ${f.prevLabel} → ${f.nextLabel}`
                          : f.prevLabel
                            ? `After ${f.prevLabel}`
                            : `Before ${f.nextLabel}`}
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-1.5">
                      <span
                        className={`min-w-0 truncate ${tight ? 'text-amber-600 font-medium' : 'text-slate-500'}`}
                      >
                        <span className="font-mono">{timeRange(f)}</span>
                        {' · '}
                        {tight
                          ? `tight, ${f.gapMin} min free`
                          : `${Math.round((f.gapMin / 60) * 10) / 10} h free`}
                      </span>
                      {draft?.fit.dateStr === f.dateStr ? (
                        <span className="inline-flex items-center justify-center gap-1 h-7 w-[106px] shrink-0 rounded-md bg-violet-100 text-violet-700 font-semibold whitespace-nowrap">
                          <Eye className="w-3 h-3" />
                          Draft here
                        </span>
                      ) : (
                        <button
                          type="button"
                          data-testid="add-to-day-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            onDraft(f, candidate);
                          }}
                          className="inline-flex items-center justify-center gap-1 h-7 w-[106px] shrink-0 rounded-md bg-violet-600 text-white font-medium whitespace-nowrap hover:bg-violet-700 cursor-pointer border-0"
                          title={`Preview a draft at ${timeRange(f)}. Nothing is saved until you keep it.`}
                        >
                          <Eye className="w-3 h-3" />
                          {draft ? 'Move draft' : 'Preview'}
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
            <p className="m-0 text-[11px] text-slate-400">
              Mock ranking: straight-line detour and free time between neighbouring stops. Opening
              hours and real travel times are not considered yet.
            </p>
          </>
        )}
      </div>
    </div>
  );
};
