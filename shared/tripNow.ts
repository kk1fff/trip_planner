import { getTimezoneOffsetMinutes, getTimezoneShortName, isValidTimezone, utcMsToZonedParts } from './timezone.js';
import type { PhoneDay, PhoneNode } from './phoneModel.js';

export type NowPosition =
  /** The current trip-local date is not one of the trip's days. */
  | { status: 'outside'; relation: 'before' | 'after' | 'between' }
  /** A block (activity or transition) is in progress. */
  | { status: 'in'; dayIndex: number; nodeKey: string; minutesLeft: number; progress: number }
  /** Between items: the pointer line goes just before `beforeKey` (null = after the last item). */
  | { status: 'gap'; dayIndex: number; beforeKey: string | null; nextKey: string | null; minutesToNext: number | null };

/** HH:MM of an instant in a given timezone. */
export function clockLabel(utcMs: number, tz: string): string {
  const p = utcMsToZonedParts(utcMs, tz);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

/** Instant a node starts for pointer placement; flexible hotels sit at the edges of the day. */
function placementStart(n: PhoneNode): number {
  if (n.startUtc !== null) return n.startUtc;
  return n.kind === 'hotel-end' ? Infinity : -Infinity;
}

/**
 * Where "now" falls in the trip. Always judged in the TRIP timezone (never the phone's): the day
 * is the trip-local date, and in-progress is a plain instant comparison, so DST changes inside a
 * day are handled by the instants themselves.
 */
export function computeNowPosition(days: PhoneDay[], nowMs: number, tripTz: string): NowPosition {
  // A block that runs past midnight is still in progress after its day is over (and after the
  // trip's last day), so look at every block before deciding by date.
  const all = days.flatMap((d) => d.nodes).filter((n) => n.kind === 'activity' || n.kind === 'transition');
  const current = all.find((n) => n.startUtc !== null && n.endUtc !== null && n.startUtc <= nowMs && nowMs < n.endUtc);
  if (current && current.startUtc !== null && current.endUtc !== null) {
    const span = current.endUtc - current.startUtc;
    return {
      status: 'in',
      dayIndex: current.dayIndex,
      nodeKey: current.key,
      minutesLeft: Math.max(1, Math.ceil((current.endUtc - nowMs) / 60000)),
      progress: span > 0 ? Math.min(1, Math.max(0, (nowMs - current.startUtc) / span)) : 0,
    };
  }

  const today = utcMsToZonedParts(nowMs, tripTz).dateStr;
  const day = days.find((d) => d.date === today);
  if (!day) {
    const first = days[0]?.date;
    const last = days[days.length - 1]?.date;
    const relation = !first || today < first ? 'before' : last && today > last ? 'after' : 'between';
    return { status: 'outside', relation };
  }

  const before = day.nodes.find((n) => placementStart(n) > nowMs);
  const next = day.nodes.find((n) => n.kind === 'activity' && n.startUtc !== null && n.startUtc > nowMs);
  return {
    status: 'gap',
    dayIndex: day.index,
    beforeKey: before ? before.key : null,
    nextKey: next ? next.key : null,
    minutesToNext: next && next.startUtc !== null ? Math.ceil((next.startUtc - nowMs) / 60000) : null,
  };
}

/** True while the trip is under way (the pointer or a NOW badge exists). */
export function isTripInProgress(pos: NowPosition): boolean {
  return pos.status !== 'outside';
}

const ABBR: Record<string, string> = {
  'Asia/Tokyo': 'JST',
  'Asia/Seoul': 'KST',
  'Asia/Kolkata': 'IST',
  'Asia/Calcutta': 'IST',
  'Asia/Shanghai': 'CST',
  'Asia/Taipei': 'CST',
  'Asia/Hong_Kong': 'HKT',
  'Asia/Singapore': 'SGT',
  'Asia/Bangkok': 'ICT',
  'Australia/Sydney': 'AEST',
};

/** Short zone name: a known abbreviation where Intl only offers "GMT+9", else Intl's own. */
export function zoneAbbreviation(tz: string, atMs: number): string {
  const intl = getTimezoneShortName(tz, atMs);
  if (/^GMT[+-]/.test(intl) && ABBR[tz]) return ABBR[tz];
  return intl;
}

function cityOf(tz: string): string {
  const last = tz.split('/').pop() ?? tz;
  return last.replace(/_/g, ' ');
}

function hoursText(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

export interface TimezoneNotice {
  text: string;
  tripAbbr: string;
  phoneAbbr: string;
  /** Positive: the phone's clock is behind the trip's. */
  behindMinutes: number;
}

/** A notice when the phone's timezone offset differs from the trip's at this moment; else null. */
export function timezoneNotice(tripTz: string, phoneTz: string, nowMs: number): TimezoneNotice | null {
  if (!isValidTimezone(tripTz) || !isValidTimezone(phoneTz)) return null;
  const diff = getTimezoneOffsetMinutes(tripTz, nowMs) - getTimezoneOffsetMinutes(phoneTz, nowMs);
  if (diff === 0) return null;
  const tripAbbr = zoneAbbreviation(tripTz, nowMs);
  const phoneAbbr = zoneAbbreviation(phoneTz, nowMs);
  const dir = diff > 0 ? 'behind' : 'ahead of';
  return {
    text: `Times are ${cityOf(tripTz)} time (${tripAbbr}). Your phone is on ${phoneAbbr}, ${hoursText(Math.abs(diff))} ${dir} the trip.`,
    tripAbbr,
    phoneAbbr,
    behindMinutes: diff,
  };
}

export function deviceTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}
