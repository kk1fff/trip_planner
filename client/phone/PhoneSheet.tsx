import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ExternalLink, MapPin, Navigation, X } from 'lucide-react';
import type { Todo } from '../../shared/types';
import { PLACE_ICONS } from '../components/BlockPlaces';
import { lineDistance, transitionEnds } from './measure';
import { loadDistanceUnit } from '../distance';
import { hasCoords, loadShowPlaces, placesForNode, saveShowPlaces } from './placePins';
import { directionsUrl, placeUrl } from './gmaps';
import type { PhoneNode } from '../../shared/phoneModel.js';
import { PhoneMap } from './PhoneMap';
import type { MapView } from './presence';
import { ModeIcon } from './PhoneList';
import { CATEGORY_COLOR, CATEGORY_LABEL, MODE_LABEL, TRANSITION_COLOR, durationText } from './theme';
import { downControl, swipeAction, type SheetAction, type SheetLevel } from './sheet';

export const BAR_PX = 60;
/** CSS height of the sheet at each level (relative to the phone screen). */
export const SHEET_HEIGHT: Record<SheetLevel, string> = { 0: '0px', 1: `${BAR_PX}px`, 2: '56%', 3: '92%' };

/** The Google Maps link for a node: directions for a transition, a place search otherwise. */
export function nodeMapsLink(n: PhoneNode): { href: string; label: string } | null {
  if (n.kind === 'transition' && n.block && n.from && n.to) {
    const href = directionsUrl(
      { name: n.from.location || n.from.label, address: n.from.address, lat: n.from.lat, lng: n.from.lng },
      { name: n.to.location || n.to.label, address: n.to.address, lat: n.to.lat, lng: n.to.lng },
      n.block.travelMode
    );
    return href ? { href, label: 'Directions' } : null;
  }
  const src = n.hotel ?? n.block;
  if (!src) return null;
  const href = placeUrl({ name: n.title, address: src.address, lat: src.lat, lng: src.lng });
  return href ? { href, label: 'Google Maps' } : null;
}

function subtitle(n: PhoneNode): string {
  if (n.kind === 'transition' && n.block) {
    return `${MODE_LABEL[n.block.travelMode] ?? 'Transit'} · ${n.block.durationText || durationText(n.block.startUtc, n.block.endUtc)} · ${n.startLabel}–${n.endLabel}`;
  }
  if (n.kind === 'hotel-start' || n.kind === 'hotel-end') {
    return `${n.kind === 'hotel-start' ? 'Start' : 'End'} hotel${n.startLabel ? ` · ${n.startLabel}` : ''} · Day ${n.dayIndex + 1}`;
  }
  const b = n.block!;
  return `Day ${n.dayIndex + 1} · ${n.startLabel}–${n.endLabel} · ${durationText(b.startUtc, b.endUtc)}`;
}

function nodeColor(n: PhoneNode): string {
  if (n.kind === 'transition') return TRANSITION_COLOR;
  if (n.kind === 'activity') return CATEGORY_COLOR[n.block?.category ?? 'other'];
  return CATEGORY_COLOR.hotel;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-3.5">
      <h3 className="m-0 mb-1.5 text-[10.5px] font-bold uppercase tracking-wider text-slate-500">{title}</h3>
      {children}
    </section>
  );
}

function KV({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-2.5 border-b border-slate-100 py-1.5 text-[13px]">
      <span className="w-[70px] shrink-0 text-slate-500">{k}</span>
      <span className="min-w-0 flex-1 break-words">{children}</span>
    </div>
  );
}

function Pill({ children }: { children: React.ReactNode }) {
  return <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-100 px-2 text-[10.5px] font-semibold leading-5 text-slate-600">{children}</span>;
}

export function MapsLink({ link, className = '' }: { link: { href: string; label: string }; className?: string }) {
  return (
    <a href={link.href} target="_blank" rel="noopener noreferrer" className={`inline-flex items-center gap-1 text-blue-700 no-underline ${className}`}>
      <ExternalLink className="w-3.5 h-3.5" />
      {link.label === 'Directions' ? 'Open directions in Google Maps' : 'Open in Google Maps'}
    </a>
  );
}

/** Read-only details of one node: where, notes, places, todos. */
export const PhoneDetails: React.FC<{ node: PhoneNode; todos: Todo[]; focusedPlaceId?: string | null; onPlaceTap?: (id: string) => void; youPos?: { lat: number; lng: number } | null }> = ({ node, todos, focusedPlaceId = null, onPlaceTap, youPos = null }) => {
  const link = nodeMapsLink(node);
  const b = node.block;
  const h = node.hotel;
  const src = b ?? h;
  const target = src && typeof src.lat === 'number' && typeof src.lng === 'number' ? { lat: src.lat, lng: src.lng } : null;
  const ends = transitionEnds(node);
  const myTodos = b ? todos.filter((t) => t.blockId === b.id) : [];
  return (
    <div data-testid="phone-details-content">
      <div className="pb-2 pt-3">
        <h2 className="m-0 text-lg leading-tight">{node.title}</h2>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {node.kind === 'activity' && b && <Pill>{CATEGORY_LABEL[b.category] ?? 'Other'}</Pill>}
          {node.kind === 'transition' && b && (
            <Pill>
              <ModeIcon mode={b.travelMode} className="w-3 h-3" />
              {MODE_LABEL[b.travelMode] ?? 'Transit'}
            </Pill>
          )}
          {b && <Pill>{node.startLabel}–{node.endLabel}</Pill>}
          {b && <Pill>{b.durationText || durationText(b.startUtc, b.endUtc)}</Pill>}
          {node.kind === 'transition' && b?.costEstimate && <Pill>{b.costEstimate}</Pill>}
          {h && <Pill>{node.kind === 'hotel-start' ? 'Start' : 'End'} of day {node.dayIndex + 1}</Pill>}
          {h && <Pill>{h.localTime || 'Flexible time'}</Pill>}
        </div>
      </div>

      {node.kind === 'transition' ? (
        <Section title="Route">
          <KV k="From">{node.from?.label ?? '—'}</KV>
          <KV k="To">{node.to?.label ?? '—'}</KV>
          {ends && (
            <KV k="Distance">
              <span data-testid="phone-transition-distance">{lineDistance(ends.from, ends.to, loadDistanceUnit())}</span>{' '}
              <small className="text-slate-500">straight line</small>
            </KV>
          )}
          {link && <KV k="Map"><MapsLink link={link} /></KV>}
        </Section>
      ) : (
        <Section title="Where">
          {b?.location && <KV k="Place">{b.location}</KV>}
          {(b?.address || h?.address) && <KV k="Address">{b?.address || h?.address}</KV>}
          {h?.location && h.location !== h.name && <KV k="Place">{h.location}</KV>}
          {youPos && target && (
            <KV k="From you">
              <span data-testid="phone-from-you">{lineDistance(youPos, target, loadDistanceUnit())}</span>{' '}
              <small className="text-slate-500">straight line</small>
            </KV>
          )}
          {link && <KV k="Map"><MapsLink link={link} /></KV>}
        </Section>
      )}

      {(b?.notes || h?.notes) && (
        <Section title={node.kind === 'transition' ? 'Directions' : 'Notes'}>
          <div className="whitespace-pre-wrap rounded-[10px] border border-slate-200 bg-slate-50 px-2.5 py-2 text-[13px] leading-normal text-slate-700">{b?.notes || h?.notes}</div>
        </Section>
      )}

      {b && b.places.length > 0 && (
        <Section title={`Places to visit here (${b.places.length})`}>
          {onPlaceTap && <p className="m-0 mb-1 text-[11.5px] text-slate-500">Tap a place to find it on the map.</p>}
          <ul className="m-0 list-none p-0" data-testid="phone-places">
            {b.places.map((p, i) => {
              const pl = placeUrl({ name: p.title, address: p.address, lat: p.lat, lng: p.lng });
              const Icon = PLACE_ICONS[p.type] ?? MapPin;
              const pinned = hasCoords(p);
              const hot = focusedPlaceId === p.id;
              return (
                <li
                  key={p.id}
                  data-testid="phone-place-row"
                  data-focused={hot ? 'true' : undefined}
                  className={`flex items-center gap-1 rounded-[10px] border py-1 pl-1 ${hot ? 'border-amber-300 bg-amber-50' : 'border-transparent border-b-slate-100'}`}
                >
                  <button
                    type="button"
                    disabled={!pinned || !onPlaceTap}
                    aria-pressed={pinned && onPlaceTap ? hot : undefined}
                    onClick={() => onPlaceTap?.(p.id)}
                    className="flex min-h-10 min-w-0 flex-1 items-center gap-2 border-0 bg-transparent p-1 text-left cursor-pointer disabled:cursor-default"
                  >
                    <span aria-hidden className="relative grid h-[30px] w-[30px] shrink-0 place-items-center rounded-[9px] bg-amber-100 text-amber-700">
                      <Icon className="w-3.5 h-3.5" />
                      <i className="absolute -right-1.5 -top-1.5 grid h-[15px] min-w-[15px] place-items-center rounded-full border-[1.5px] border-white bg-slate-900 px-0.5 text-[9px] font-bold not-italic text-white">{i + 1}</i>
                    </span>
                    <span className="min-w-0 flex-1 text-[13px]">
                      <b className="block">{p.title || 'Untitled place'}</b>
                      <small className="text-[11.5px] text-slate-500">{[p.type, p.address, pinned ? '' : 'no pin (no coordinates)'].filter(Boolean).join(' · ')}</small>
                    </span>
                  </button>
                  {pl && (
                    <a href={pl} target="_blank" rel="noopener noreferrer" aria-label={`Open ${p.title} in Google Maps`} className="grid h-10 w-10 shrink-0 place-items-center text-blue-700">
                      <ExternalLink className="w-4 h-4" />
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        </Section>
      )}

      {myTodos.length > 0 && (
        <Section title="Todos">
          <ul data-testid="phone-details-todos" className="m-0 list-none p-0">
            {myTodos.map((t) => (
              <li key={t.id} className={`flex items-center gap-2 py-1.5 text-[13px] ${t.done ? 'text-slate-500 line-through' : ''}`}>
                <span
                  aria-hidden
                  className={`grid h-4 w-4 shrink-0 place-items-center rounded-[5px] border-[1.5px] ${t.done ? 'border-emerald-500 bg-emerald-500 text-white' : 'border-slate-400'}`}
                >
                  {t.done && <Check className="w-3 h-3" />}
                </span>
                <span className="sr-only">{t.done ? 'Done: ' : 'To do: '}</span>
                {t.title}
              </li>
            ))}
          </ul>
          <p className="mt-1.5 text-[11px] text-slate-500">View only — tick these off on a computer.</p>
        </Section>
      )}
      <div className="h-6" />
    </div>
  );
};

interface Props {
  level: SheetLevel;
  node: PhoneNode | null;
  dayNodes: PhoneNode[];
  hasPrev: boolean;
  hasNext: boolean;
  offline: boolean;
  onMapView?: (v: MapView) => void;
  todos: Todo[];
  dispatch: (a: SheetAction) => void;
  onStep: (dir: -1 | 1) => void;
  onSelectKey: (key: string) => void;
  /** Where the user is, when they share their location. */
  youPos?: { lat: number; lng: number } | null;
}

export const PhoneSheet: React.FC<Props> = ({ level, node, dayNodes, hasPrev, hasNext, offline, onMapView, todos, dispatch, onStep, onSelectKey, youPos = null }) => {
  const y0 = useRef<number | null>(null);
  const detailsRef = useRef<HTMLDivElement | null>(null);
  const [showPlaces, setShowPlaces] = useState<boolean>(() => loadShowPlaces());
  const [focusedPlaceId, setFocusedPlaceId] = useState<string | null>(null);
  const places = placesForNode(node);

  // Escape steps back one level, like the ▼ button.
  useEffect(() => {
    if (level === 0) return;
    const onKey = (e: KeyboardEvent) => {
      // Escape closes an open menu or todo list first; only then does it step the sheet back.
      if (e.key === 'Escape' && !document.querySelector('[data-testid="phone-menu"], [data-testid="phone-todos"]')) dispatch({ type: 'down' });
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [level, dispatch]);

  useEffect(() => {
    if (detailsRef.current) detailsRef.current.scrollTop = 0;
  }, [node?.key]);

  // A picked place belongs to the selection it was picked in.
  useEffect(() => setFocusedPlaceId(null), [node?.key]);

  // A picked place that no longer exists (the plan changed under us) is forgotten.
  useEffect(() => {
    if (focusedPlaceId && !places.some((p) => p.id === focusedPlaceId && hasCoords(p))) setFocusedPlaceId(null);
  }, [focusedPlaceId, places]);

  const togglePlaces = () => {
    const next = !showPlaces;
    setShowPlaces(next);
    saveShowPlaces(next);
    if (!next) setFocusedPlaceId(null);
  };
  const pickPlace = (id: string) => setFocusedPlaceId((cur) => (cur === id ? null : id));
  // A row tap also drops the sheet from details to the map, so the pin is actually visible.
  const tapPlaceRow = (id: string) => {
    const p = places.find((x) => x.id === id);
    if (!p || !hasCoords(p)) return;
    if (!showPlaces) {
      setShowPlaces(true);
      saveShowPlaces(true);
    }
    if (level === 3) {
      // From details: always show it on the map (even when it was already the picked one).
      setFocusedPlaceId(id);
      dispatch({ type: 'down' });
    } else {
      pickPlace(id);
    }
  };

  const link = node ? nodeMapsLink(node) : null;
  const folded = level === 0 || !node;
  const color = node ? nodeColor(node) : '#94a3b8';
  const down = downControl(level === 0 ? 1 : level);

  const swiped = useRef(false);
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    y0.current = e.clientY;
    swiped.current = false;
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    // Once it is clearly a swipe, keep receiving events even when the finger leaves the bar (mouse; touch is implicit).
    if (y0.current !== null && Math.abs(e.clientY - y0.current) > 10 && !e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (y0.current === null) return;
    const a = swipeAction(e.clientY - y0.current);
    y0.current = null;
    if (a) {
      swiped.current = true; // the click that follows belongs to the swipe, not to a button
      dispatch(a);
    }
  };
  const onClickCapture = (e: React.MouseEvent) => {
    if (swiped.current) {
      swiped.current = false;
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const btnBase = 'inline-flex h-10 min-w-10 items-center justify-center gap-1 rounded-[10px] border px-2 text-xs font-semibold cursor-pointer disabled:opacity-35 disabled:cursor-default';
  const iconBtn = `${btnBase} border-slate-300 bg-white text-slate-700`;
  const primaryBtn = `${btnBase} border-blue-600 bg-blue-600 text-white`;

  return (
    <section
      aria-label="Map and details"
      aria-hidden={folded}
      inert={folded}
      data-testid="phone-sheet"
      data-level={level}
      className="phone-motion absolute inset-x-0 bottom-0 z-40 flex flex-col overflow-hidden rounded-t-[18px] border-t border-slate-200 bg-white shadow-[0_-6px_24px_rgba(15,23,42,.15)]"
      style={{
        height: SHEET_HEIGHT[level === 0 ? 1 : level],
        transform: folded ? 'translateY(100%)' : 'none',
        visibility: folded ? 'hidden' : 'visible',
        transition: `height .28s ease, transform .28s ease, visibility 0s linear ${folded ? '.28s' : '0s'}`,
        paddingBottom: 'env(safe-area-inset-bottom)',
      }}
    >
      {node && (
        <>
          <div
            data-testid="phone-sheet-bar"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={() => (y0.current = null)}
            onClickCapture={onClickCapture}
            className="relative flex shrink-0 items-center gap-2 px-2.5 pt-2"
            style={{ height: BAR_PX, touchAction: 'none' }}
          >
            <i aria-hidden className="absolute left-1/2 top-[5px] h-1 w-[38px] -translate-x-1/2 rounded-full bg-slate-300" />
            <button type="button" aria-label="Previous item" data-testid="sheet-prev" disabled={!hasPrev} onClick={() => onStep(-1)} className={iconBtn}>
              <ChevronLeft className="w-4 h-4" />
            </button>
            <button
              type="button"
              data-testid="sheet-title"
              aria-label={`${node.title}. ${level === 2 ? 'Collapse map' : 'Open map'}`}
              onClick={() => dispatch({ type: 'toggleMap' })}
              className="block min-w-0 flex-1 border-0 bg-transparent p-0 text-left leading-tight cursor-pointer"
            >
              <b className="flex items-center gap-1.5 text-[13.5px]">
                <i aria-hidden className="h-[9px] w-[9px] shrink-0 rounded-full" style={{ background: color }} />
                <span className="truncate">{node.title}</span>
              </b>
              <small className="block truncate text-[11px] text-slate-500">{subtitle(node)}</small>
            </button>
            <button type="button" aria-label="Next item" data-testid="sheet-next" disabled={!hasNext} onClick={() => onStep(1)} className={iconBtn}>
              <ChevronRight className="w-4 h-4" />
            </button>
            {level < 3 && (
              <button
                type="button"
                data-testid="sheet-up"
                onClick={() => dispatch({ type: 'up' })}
                className={primaryBtn}
              >
                {level === 1 ? 'Map' : 'Details'}
                <ChevronUp className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              data-testid="sheet-down"
              aria-label={down === 'close' ? 'Close and fold' : 'Back one level'}
              onClick={() => dispatch({ type: 'down' })}
              className={iconBtn}
            >
              {down === 'close' ? <X className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>
          </div>

          <div
            data-testid="phone-map-wrap"
            className="phone-motion relative min-h-0 overflow-hidden border-t border-slate-200 bg-slate-200"
            style={{ flex: level === 3 ? '0 0 170px' : level === 2 ? '1 1 0' : '0 0 0', transition: 'flex-basis .28s ease' }}
          >
            {level >= 2 && (
              <>
                <PhoneMap
                  dayNodes={dayNodes}
                  selected={node}
                  offline={offline}
                  onSelect={onSelectKey}
                  onViewChange={onMapView}
                  places={places}
                  showPlaces={showPlaces}
                  onTogglePlaces={togglePlaces}
                  focusedPlaceId={focusedPlaceId}
                  onPlacePick={pickPlace}
                  youPos={youPos}
                />
                {link && (
                  <a
                    href={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="gmaps-btn"
                    className="absolute bottom-2 right-2 z-[500] inline-flex h-10 items-center gap-1.5 rounded-full border border-slate-300 bg-white pl-2.5 pr-3 text-[12.5px] font-bold text-blue-700 no-underline shadow-md"
                  >
                    {link.label === 'Directions' ? <Navigation className="w-4 h-4" /> : <MapPin className="w-4 h-4" />}
                    {link.label}
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </>
            )}
          </div>

          {level === 2 && (
            <div className="flex shrink-0 border-t border-slate-100 bg-slate-50 px-2.5 py-1.5">
              <button
                type="button"
                data-testid="sheet-details"
                onClick={() => dispatch({ type: 'up' })}
                className="flex h-10 flex-1 items-center justify-center gap-1.5 rounded-[10px] border border-slate-300 bg-white text-[13px] font-semibold text-slate-700 cursor-pointer"
              >
                <ChevronUp className="w-4 h-4" />
                Details
              </button>
            </div>
          )}

          {level === 3 && (
            <div ref={detailsRef} data-testid="phone-details" className="min-h-0 flex-1 overflow-y-auto bg-white px-3.5" style={{ overscrollBehavior: 'contain' }}>
              <PhoneDetails node={node} todos={todos} focusedPlaceId={showPlaces ? focusedPlaceId : null} onPlaceTap={tapPlaceRow} youPos={youPos} />
            </div>
          )}
        </>
      )}
    </section>
  );
};
