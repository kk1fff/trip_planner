import React from 'react';
import { BedDouble, Bike, Car, Check, Footprints, MapPin, TrainFront } from 'lucide-react';
import type { TravelMode } from '../../shared/types';
import { formatNiceDate } from '../../shared/timezone';
import type { PhoneDay, PhoneNode } from '../../shared/phoneModel.js';
import { clockLabel, type NowPosition } from '../../shared/tripNow.js';
import { CATEGORY_COLOR, CATEGORY_LABEL, MODE_LABEL, durationText } from './theme';

export function ModeIcon({ mode, className = 'w-3.5 h-3.5' }: { mode: TravelMode; className?: string }) {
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

export interface TodoCount {
  done: number;
  total: number;
}

interface Props {
  days: PhoneDay[];
  selKey: string | null;
  now: NowPosition;
  nowMs: number;
  tripTz: string;
  /** The phone's timezone when it differs from the trip's, else null (shows both clocks). */
  phoneTz: string | null;
  todoCounts: Map<string, TodoCount>;
  onTap: (key: string) => void;
  /** Items the agent is pointing at (pulsing outline). */
  focusKeys: Set<string>;
  /** Items an agent changed since the user last looked ("Updated by Claude"). */
  changedKeys: Set<string>;
  scrollRef: React.RefObject<HTMLElement | null>;
  onScroll: () => void;
  /** CSS length of the space the open sheet covers at the bottom. */
  bottomPad: string;
}

const NOW_RED = '#ef4444';

function NowLine({ now, nowMs, tripTz, phoneTz, nextTitle }: { now: Extract<NowPosition, { status: 'gap' }>; nowMs: number; tripTz: string; phoneTz: string | null; nextTitle: string | null }) {
  const m = now.minutesToNext;
  const nextText =
    nextTitle && m !== null ? `next: ${nextTitle} in ${m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}` : `${m} min`}` : 'nothing more today';
  return (
    <div
      data-testid="now-line"
      data-now-target
      role="separator"
      aria-label={`Now, ${clockLabel(nowMs, tripTz)}`}
      className="relative flex items-center gap-1.5 my-1.5 ml-[50px] text-[11px] font-bold"
      style={{ color: NOW_RED }}
    >
      <span aria-hidden className="absolute -left-1.5 right-0 top-1/2 border-t-2" style={{ borderColor: NOW_RED }} />
      <i aria-hidden className="relative -ml-1.5 w-2.5 h-2.5 rounded-full" style={{ background: NOW_RED, boxShadow: '0 0 0 4px #ef444433' }} />
      <span className="relative rounded-full px-2 py-px text-white whitespace-nowrap" style={{ background: NOW_RED }}>
        NOW {clockLabel(nowMs, tripTz)}
      </span>
      <small className="relative min-w-0 truncate bg-white px-1.5 text-[10.5px] font-medium text-slate-600">
        {nextText}
        {phoneTz ? ` · phone ${clockLabel(nowMs, phoneTz)}` : ''}
      </small>
    </div>
  );
}

function Chip({ children, tone = 'slate' }: { children: React.ReactNode; tone?: 'slate' | 'amber' | 'green' }) {
  const cls = {
    slate: 'bg-slate-100 text-slate-600 border-slate-200',
    amber: 'bg-amber-50 text-amber-700 border-amber-200',
    green: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  }[tone];
  return <span className={`inline-flex items-center gap-1 rounded-full border px-1.5 text-[10.5px] font-semibold leading-4 ${cls}`}>{children}</span>;
}

function NowBadge({ now, nowMs, phoneTz }: { now: Extract<NowPosition, { status: 'in' }>; nowMs: number; phoneTz: string | null }) {
  return (
    <>
      <div
        data-testid="now-badge"
        className="mt-1.5 inline-flex items-center gap-1 rounded-full px-2 text-[10px] font-extrabold tracking-wide text-white"
        style={{ background: NOW_RED }}
      >
        <span aria-hidden className="w-1.5 h-1.5 rounded-full bg-white" />
        NOW · {now.minutesLeft} min left{phoneTz ? ` · phone ${clockLabel(nowMs, phoneTz)}` : ''}
      </div>
      <div aria-hidden className="absolute left-0 right-0 bottom-0 h-[3px]" style={{ background: '#ef444422' }}>
        <b className="block h-full" style={{ width: `${Math.round(now.progress * 100)}%`, background: NOW_RED }} />
      </div>
    </>
  );
}

export const PhoneList: React.FC<Props> = ({ days, selKey, now, nowMs, tripTz, phoneTz, todoCounts, onTap, focusKeys, changedKeys, scrollRef, onScroll, bottomPad }) => {
  const inKey = now.status === 'in' ? now.nodeKey : null;
  const nextTitle = (() => {
    if (now.status !== 'gap' || !now.nextKey) return null;
    for (const d of days) for (const n of d.nodes) if (n.key === now.nextKey) return n.title;
    return null;
  })();

  const renderNode = (n: PhoneNode) => {
    const sel = n.key === selKey;
    const isNow = n.key === inKey && now.status === 'in';
    const focus = focusKeys.has(n.key);
    const changed = changedKeys.has(n.key);
    const focusAttr = focus ? { 'data-agent-focus': 'true' } : {};
    const focusCls = focus ? 'phone-pulse ring-4 ring-amber-400' : '';
    const nowInfo = isNow ? (now as Extract<NowPosition, { status: 'in' }>) : null;

    if (n.kind === 'transition' && n.block) {
      const b = n.block;
      const label = `${MODE_LABEL[b.travelMode] ?? 'Transit'} · ${b.durationText || durationText(b.startUtc, b.endUtc)}${b.costEstimate ? ` · ${b.costEstimate}` : ''}`;
      return (
        <div key={n.key} className="flex items-center gap-2" data-testid={`row-${n.key}`} {...(isNow ? { 'data-now-target': true } : {})}>
          <div className={`w-[42px] shrink-0 text-right font-mono text-[10px] ${isNow ? 'font-bold' : 'text-slate-500'}`} style={isNow ? { color: NOW_RED } : undefined}>
            {isNow ? 'NOW' : ''}
          </div>
          <button
            type="button"
            data-key={n.key}
            {...focusAttr}
            aria-pressed={sel}
            aria-label={`Transition: ${n.title}, ${n.startLabel}–${n.endLabel}, ${label}`}
            onClick={() => onTap(n.key)}
            className={`relative ml-5 flex min-h-11 w-full min-w-0 items-center gap-1.5 border-0 border-l-2 border-dashed bg-transparent py-1.5 pl-3 text-left text-[11.5px] cursor-pointer ${focusCls} ${
              sel ? 'border-emerald-500 font-semibold text-emerald-700' : isNow ? 'font-bold' : 'border-slate-300 text-slate-600'
            }`}
            style={isNow ? { color: NOW_RED, borderColor: NOW_RED, borderStyle: 'solid' } : undefined}
          >
            <ModeIcon mode={b.travelMode} className="w-3.5 h-3.5 shrink-0 text-indigo-600" />
            <span className="min-w-0 truncate">{label}</span>
            {changed && <span data-testid={`changed-${n.key}`} className="shrink-0 rounded-full bg-violet-100 px-1.5 text-[10px] font-bold text-violet-700">Updated by Claude</span>}
            {nowInfo && <span className="shrink-0 text-[10px] font-extrabold">· {nowInfo.minutesLeft} min left</span>}
          </button>
        </div>
      );
    }

    if (n.kind === 'hotel-start' || n.kind === 'hotel-end') {
      const slot = n.kind === 'hotel-start' ? 'Start' : 'End';
      return (
        <div key={n.key} className="flex gap-2 items-stretch" data-testid={`row-${n.key}`}>
          <div className="w-[42px] shrink-0 pt-2.5 text-right font-mono text-[11px] leading-tight text-slate-500">
            {n.startLabel}
            <i className="block text-[10px] not-italic text-slate-400">{slot}</i>
          </div>
          <button
            type="button"
            data-key={n.key}
            {...focusAttr}
            aria-pressed={sel}
            aria-label={`${slot} hotel: ${n.title}${n.startLabel ? `, ${n.startLabel}` : ''}`}
            onClick={() => onTap(n.key)}
            className={`my-[3px] min-h-11 flex-1 min-w-0 rounded-[11px] border border-l-4 bg-slate-50 px-2.5 py-2 text-left text-[12.5px] font-semibold cursor-pointer ${focusCls} ${
              sel ? 'border-emerald-500 ring-2 ring-emerald-500/20' : 'border-slate-200'
            }`}
            style={{ borderLeftColor: CATEGORY_COLOR.hotel }}
          >
            <span className="flex items-start gap-1.5">
              <BedDouble className="w-3.5 h-3.5 mt-0.5 shrink-0 text-rose-500" />
              <span className="min-w-0">{n.title}</span>
            </span>
          </button>
        </div>
      );
    }

    // activity
    const b = n.block!;
    const color = CATEGORY_COLOR[b.category] ?? CATEGORY_COLOR.other;
    const counts = todoCounts.get(b.id);
    return (
      <div key={n.key} className="flex gap-2 items-stretch" data-testid={`row-${n.key}`}>
        <div className="w-[42px] shrink-0 pt-2.5 text-right font-mono text-[11px] leading-tight text-slate-500">
          {n.startLabel}
          <i className="block text-[10px] not-italic text-slate-400">{durationText(b.startUtc, b.endUtc)}</i>
        </div>
        <button
          type="button"
          data-key={n.key}
          {...focusAttr}
          {...(isNow ? { 'data-now-target': true } : {})}
          aria-pressed={sel}
          aria-label={`${n.title}, ${n.startLabel}–${n.endLabel}`}
          onClick={() => onTap(n.key)}
          className={`relative my-[3px] block min-h-11 flex-1 min-w-0 overflow-hidden rounded-[11px] border border-l-4 bg-white px-2.5 py-2 text-left shadow-xs cursor-pointer ${focusCls} ${
            sel ? 'border-emerald-500 ring-[3px] ring-emerald-500/20' : isNow ? '' : 'border-slate-200'
          }`}
          style={{ borderLeftColor: color, ...(isNow && !sel ? { borderColor: NOW_RED, borderLeftColor: color, boxShadow: '0 0 0 2px #ef444433' } : {}) }}
        >
          <span className="flex items-start gap-1.5 text-[13.5px] font-semibold leading-tight">
            <span aria-hidden className="mt-px grid w-[18px] h-[18px] shrink-0 place-items-center rounded-full text-[10px] font-bold text-white" style={{ background: color }}>
              {n.ordinal}
            </span>
            <span className="min-w-0 flex-1">{n.title}</span>
          </span>
          <span className="mt-0.5 block truncate text-[11.5px] text-slate-500">
            {[b.location, `${n.startLabel}–${n.endLabel}`].filter(Boolean).join(' · ')}
          </span>
          <span className="mt-1.5 flex flex-wrap gap-1.5">
            {changed && (
              <span data-testid={`changed-${n.key}`} className="inline-flex items-center rounded-full bg-violet-100 px-1.5 py-0.5 text-[10.5px] font-bold text-violet-700">
                Updated by Claude
              </span>
            )}
            <Chip>{CATEGORY_LABEL[b.category] ?? 'Other'}</Chip>
            {b.places.length > 0 && (
              <Chip>
                <MapPin className="w-3 h-3" />
                {b.places.length}
              </Chip>
            )}
            {counts && counts.total > 0 && (
              <Chip tone={counts.done === counts.total ? 'green' : 'amber'}>
                <Check className="w-3 h-3" />
                {counts.done}/{counts.total}
              </Chip>
            )}
          </span>
          {nowInfo && <NowBadge now={nowInfo} nowMs={nowMs} phoneTz={phoneTz} />}
        </button>
      </div>
    );
  };

  return (
    <main
      ref={scrollRef as React.RefObject<HTMLElement>}
      data-testid="phone-list"
      onScroll={onScroll}
      className="relative flex-1 min-h-0 overflow-y-auto overflow-x-hidden bg-white"
      style={{ overscrollBehavior: 'contain' }}
    >
      {days.map((d) => {
        const gapHere = now.status === 'gap' && now.dayIndex === d.index ? now : null;
        return (
          <section
            key={d.date}
            data-day={d.index}
            data-testid={`day-${d.index}`}
            aria-label={`Day ${d.index + 1}`}
            // the last day always fills the screen, so a short one can still scroll up under its header
            className={d.index === days.length - 1 ? 'min-h-full' : undefined}
          >
            <h2 className="sticky top-0 z-[5] m-0 flex items-baseline gap-2 border-b border-slate-200 bg-white/95 px-3 pb-2 pt-2.5 backdrop-blur">
              <b className="text-sm">Day {d.index + 1}</b>
              <span className="text-xs font-normal text-slate-500">{formatNiceDate(d.date)}</span>
              <em className="ml-auto text-[11px] font-normal not-italic text-slate-500">
                {d.stopCount} {d.stopCount === 1 ? 'stop' : 'stops'}
              </em>
            </h2>
            <div className="px-2.5 pb-3.5 pt-2">
              {d.nodes.length === 0 && <p className="py-3 text-center text-xs text-slate-400">Nothing planned</p>}
              {d.nodes.map((n) => (
                <React.Fragment key={n.key}>
                  {gapHere && gapHere.beforeKey === n.key && <NowLine now={gapHere} nowMs={nowMs} tripTz={tripTz} phoneTz={phoneTz} nextTitle={nextTitle} />}
                  {renderNode(n)}
                </React.Fragment>
              ))}
              {gapHere && gapHere.beforeKey === null && <NowLine now={gapHere} nowMs={nowMs} tripTz={tripTz} phoneTz={phoneTz} nextTitle={nextTitle} />}
            </div>
          </section>
        );
      })}
      <div aria-hidden className="phone-motion" style={{ height: bottomPad, transition: 'height .28s ease' }} />
    </main>
  );
};
