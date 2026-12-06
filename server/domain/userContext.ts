import type { PhoneDay, PhoneNode } from '../../shared/phoneModel.js';
import { clockLabel, computeNowPosition, type NowPosition } from '../../shared/tripNow.js';
import { utcMsToZonedParts } from '../../shared/timezone.js';
import type { StoredPresence } from './presence.js';

/** Presence older than this is reported to the agent as stale. */
export const PRESENCE_STALE_SECONDS = 120;

export const PHONE_GUIDANCE =
  'The user is on a phone, possibly travelling, and cannot edit there. You may edit, but say what you are about to change and get their go-ahead first, and tell them afterwards what you changed. They cannot undo on the phone: if they ask you to, use list_project_versions / restore_project_version.';

export const PHONE_REMINDER =
  'User is on a phone: confirm changes with them before making them, and say what you changed. They can ask you to undo (restore_project_version).';

export interface NodeSummary {
  nodeKey: string;
  kind: PhoneNode['kind'];
  title: string;
  day: number;
  date: string;
  start: string;
  end: string;
}

export function summarizeNode(n: PhoneNode): NodeSummary {
  return {
    nodeKey: n.key,
    kind: n.kind,
    title: n.title,
    day: n.dayIndex + 1,
    date: n.date,
    start: n.startLabel,
    end: n.endLabel,
  };
}

function findNode(days: PhoneDay[], key: string | null): PhoneNode | null {
  if (!key) return null;
  for (const d of days) for (const n of d.nodes) if (n.key === key) return n;
  return null;
}

export function composeUserView(stored: StoredPresence | null, days: PhoneDay[], nowMs: number) {
  if (!stored) return null;
  const p = stored.presence;
  const ageSeconds = Math.max(0, Math.round((nowMs - stored.receivedAt) / 1000));
  const first = findNode(days, p.firstVisible);
  const last = findNode(days, p.lastVisible);
  return {
    device: p.device,
    surface: p.surface,
    sheetLevel: p.level,
    day: p.dayIndex + 1,
    firstVisible: first ? summarizeNode(first) : null,
    lastVisible: last ? summarizeNode(last) : null,
    map: p.surface === 'map' || p.surface === 'details' ? p.map : null,
    reportedAt: new Date(stored.receivedAt).toISOString(),
    ageSeconds,
    // A backgrounded or offline phone is not looking at anything right now.
    stale: ageSeconds > PRESENCE_STALE_SECONDS || p.surface === 'background' || !p.online,
  };
}

function relevant(n: PhoneNode): boolean {
  return n.kind === 'activity' || n.kind === 'transition';
}

export function composeNow(
  project: { homeTimezone: string },
  days: PhoneDay[],
  nowMs: number,
  stored: StoredPresence | null
) {
  const tz = project.homeTimezone;
  const pos: NowPosition = computeNowPosition(days, nowMs, tz);
  const base = {
    tripTimezone: tz,
    tripDate: utcMsToZonedParts(nowMs, tz).dateStr,
    tripTime: clockLabel(nowMs, tz),
    ...(stored
      ? { phoneTimezone: stored.presence.timezone, phoneTime: clockLabel(nowMs, stored.presence.timezone) }
      : {}),
  };
  if (pos.status === 'outside') {
    return { ...base, state: 'outside' as const, relation: pos.relation, current: null, previous: null, next: null };
  }
  if (pos.status === 'in') {
    const cur = findNode(days, pos.nodeKey);
    return {
      ...base,
      state: 'in' as const,
      current: cur ? summarizeNode(cur) : null,
      minutesLeft: pos.minutesLeft,
      progress: Math.round(pos.progress * 100) / 100,
      previous: null,
      next: null,
    };
  }
  const day = days.find((d) => d.index === pos.dayIndex);
  const items = (day?.nodes ?? []).filter(relevant);
  const next = findNode(days, pos.nextKey);
  const previous = [...items].reverse().find((n) => n.startUtc !== null && n.startUtc <= nowMs) ?? null;
  return {
    ...base,
    state: 'between' as const,
    current: null,
    previous: previous ? summarizeNode(previous) : null,
    next: next ? { ...summarizeNode(next), inMinutes: pos.minutesToNext } : null,
  };
}
