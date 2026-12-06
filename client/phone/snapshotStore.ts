import type { DayHotel, Project, Todo, TripBlock } from '../../shared/types';
import type { SheetLevel } from './sheet';

/** The slice of Storage we use, so tests can inject a fake (or a failing one). */
export interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  keys(): string[];
}

const SNAP_PREFIX = 'tripcanvas_phone_snapshot_v1:';
const VIEW_PREFIX = 'tripcanvas_phone_view_v1:';

/** localStorage behind try/catch: private mode, disabled storage and quota errors never throw. */
export function browserStore(): KV | null {
  try {
    const ls = window.localStorage;
    return {
      getItem: (k) => ls.getItem(k),
      setItem: (k, v) => ls.setItem(k, v),
      removeItem: (k) => ls.removeItem(k),
      keys: () => {
        const out: string[] = [];
        for (let i = 0; i < ls.length; i++) {
          const k = ls.key(i);
          if (k) out.push(k);
        }
        return out;
      },
    };
  } catch {
    return null;
  }
}

export interface StoredTrip {
  v: 1;
  /** Epoch ms of the last successful load from the server. */
  savedAt: number;
  project: Project;
  blocks: TripBlock[];
  hotels: DayHotel[];
  todos: Todo[];
  currentVersionNum: number;
}

export type SaveResult = { ok: true } | { ok: false; reason: 'unavailable' | 'quota' };

export function saveTrip(
  projectId: string,
  data: Omit<StoredTrip, 'v' | 'savedAt'>,
  now: number,
  store: KV | null = browserStore()
): SaveResult {
  if (!store) return { ok: false, reason: 'unavailable' };
  const payload = JSON.stringify({ v: 1, savedAt: now, ...data } satisfies StoredTrip);
  const key = SNAP_PREFIX + projectId;
  try {
    store.setItem(key, payload);
    return { ok: true };
  } catch {
    // Probably over quota: other trips' copies are the cheapest thing to give up.
    try {
      for (const k of store.keys()) {
        if (k.startsWith(SNAP_PREFIX) && k !== key) store.removeItem(k);
      }
      store.setItem(key, payload);
      return { ok: true };
    } catch {
      return { ok: false, reason: 'quota' };
    }
  }
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** The saved trip, or null if absent, unreadable or of an unexpected shape. */
export function loadTrip(projectId: string, store: KV | null = browserStore()): StoredTrip | null {
  if (!store) return null;
  try {
    const raw = store.getItem(SNAP_PREFIX + projectId);
    if (!raw) return null;
    const o: unknown = JSON.parse(raw);
    if (!isObj(o) || o.v !== 1 || typeof o.savedAt !== 'number') return null;
    const p = o.project;
    if (!isObj(p) || p.id !== projectId || typeof p.name !== 'string' || typeof p.homeTimezone !== 'string' || !Array.isArray(p.dates)) return null;
    if (!Array.isArray(o.blocks) || !Array.isArray(o.hotels) || !Array.isArray(o.todos)) return null;
    if (!p.dates.every((d) => typeof d === 'string')) return null;
    if (
      !o.blocks.every(
        (b) =>
          isObj(b) &&
          typeof b.id === 'string' &&
          (b.kind === 'activity' || b.kind === 'transition') &&
          typeof b.startUtc === 'number' &&
          typeof b.endUtc === 'number' &&
          typeof b.topic === 'string' &&
          typeof b.category === 'string' &&
          typeof b.travelMode === 'string' &&
          Array.isArray(b.places)
      )
    )
      return null;
    if (!o.hotels.every((h) => isObj(h) && typeof h.id === 'string' && typeof h.localDate === 'string' && typeof h.name === 'string' && (h.slot === 'start' || h.slot === 'end'))) return null;
    if (!o.todos.every((t) => isObj(t) && typeof t.id === 'string' && typeof t.title === 'string')) return null;
    return o as unknown as StoredTrip;
  } catch {
    return null;
  }
}

export function forgetTrip(projectId: string, store: KV | null = browserStore()): void {
  try {
    store?.removeItem(SNAP_PREFIX + projectId);
    store?.removeItem(VIEW_PREFIX + projectId);
  } catch {
    // ignore
  }
}

export interface StoredView {
  sel: string | null;
  level: SheetLevel;
  dayIndex: number;
}

export function saveView(projectId: string, view: StoredView, store: KV | null = browserStore()): boolean {
  if (!store) return false;
  try {
    store.setItem(VIEW_PREFIX + projectId, JSON.stringify(view));
    return true;
  } catch {
    return false;
  }
}

export function loadView(projectId: string, store: KV | null = browserStore()): StoredView | null {
  if (!store) return null;
  try {
    const raw = store.getItem(VIEW_PREFIX + projectId);
    if (!raw) return null;
    const o: unknown = JSON.parse(raw);
    if (!isObj(o)) return null;
    const sel = typeof o.sel === 'string' ? o.sel : null;
    const level = typeof o.level === 'number' && o.level >= 0 && o.level <= 3 ? (Math.trunc(o.level) as SheetLevel) : 0;
    const dayIndex = typeof o.dayIndex === 'number' && o.dayIndex >= 0 ? Math.trunc(o.dayIndex) : 0;
    return { sel, level, dayIndex };
  } catch {
    return null;
  }
}
