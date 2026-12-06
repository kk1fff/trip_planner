import type { TripBlock } from '../../shared/types';

/** How long an "Updated by Claude" marker stays if nobody taps it. */
export const CHANGED_TTL_MS = 24 * 60 * 60 * 1000;

export type ChangedMap = Record<string, number>;

/**
 * Only blocks are marked (hotels carry no author). A change counts as the agent's only when the
 * newest project version is the agent's (see PhoneApp), so a user's own restore of an old
 * agent-written version is not mistaken for new agent work.
 *
 * Blocks an agent added or changed between two copies of the trip: the new copy says the agent
 * wrote it and its `updatedAt` differs from (or is missing in) the old copy.
 */
export function agentChangedKeys(prev: TripBlock[], next: TripBlock[]): string[] {
  const before = new Map(prev.map((b) => [b.id, b.updatedAt]));
  return next.filter((b) => b.updatedBy === 'agent' && before.get(b.id) !== b.updatedAt).map((b) => `blk:${b.id}`);
}

/** Adds new keys, drops expired ones and ones that no longer exist. */
export function mergeChanged(current: ChangedMap, added: string[], nowMs: number, exists: (key: string) => boolean): ChangedMap {
  const out: ChangedMap = {};
  for (const [k, t] of Object.entries(current)) if (nowMs - t < CHANGED_TTL_MS && exists(k)) out[k] = t;
  for (const k of added) if (exists(k)) out[k] = nowMs;
  return out;
}

const KEY = (projectId: string) => `tc.phone.changed.${projectId}`;

export function loadChanged(projectId: string, nowMs = Date.now()): ChangedMap {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY(projectId)) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object') return {};
    const out: ChangedMap = {};
    for (const [k, t] of Object.entries(raw as Record<string, unknown>)) {
      if (/^blk:[A-Za-z0-9_-]+$/.test(k) && typeof t === 'number' && nowMs - t < CHANGED_TTL_MS) out[k] = t;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveChanged(projectId: string, m: ChangedMap): void {
  try {
    localStorage.setItem(KEY(projectId), JSON.stringify(m));
  } catch {
    // markers just will not survive a reload
  }
}

export function changeToast(count: number): string {
  return count === 1 ? 'Claude updated 1 item' : `Claude updated ${count} items`;
}
