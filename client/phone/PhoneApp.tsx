import React, { Component, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Clock, Crosshair, ListChecks, MessageSquare, MoreVertical, RefreshCw, Eye, WifiOff, X, Check } from 'lucide-react';
import type { AgentFocus, AppSnapshot, DayHotel, Project, Todo, TripBlock } from '../../shared/types';
import { formatNiceDate } from '../../shared/timezone';
import { ApiError, bootstrapSession, dismissAgentFocus, fetchSnapshot, resetSession, forgetProject, rememberProject, subscribeProjectEvents } from '../api';
import { TripCanvasIcon } from '../components/TripCanvasIcon';
import { buildPhoneDays, flattenNodes } from '../../shared/phoneModel.js';
import { clockLabel, computeNowPosition, deviceTimezone, isTripInProgress, timezoneNotice } from '../../shared/tripNow.js';
import { FOLDED, normalizeSheet, sheetReducer } from './sheet';
import { forgetTrip, loadTrip, loadView, saveTrip, saveView } from './snapshotStore';
import { PhoneList, type TodoCount } from './PhoneList';
import { PhoneSheet, SHEET_HEIGHT } from './PhoneSheet';
import { AgentSheet } from './AgentSheet';
import { clearCopiedId, loadCopiedId, loadSessionId, saveCopiedId, saveSessionId } from './agentSession';
import { usePhoneReporting } from './usePresence';
import { useLocationSharing } from './useLocation';
import { agentChangedKeys, changeToast, loadChanged, mergeChanged, saveChanged, type ChangedMap } from './changes';
import type { MapView } from './presence';

interface TripData {
  project: Project;
  blocks: TripBlock[];
  hotels: DayHotel[];
  todos: Todo[];
  currentVersionNum: number;
  /** Epoch ms of the copy we are showing. */
  savedAt: number;
}

const NOW_TICK_MS = 30_000;
const FETCH_TIMEOUT_MS = 20_000;
const RETRY_DELAYS_MS = [5_000, 15_000, 60_000];
const STALE_AFTER_MS = 60_000;

/** A hung request on a half-dead connection must not leave the app "loading" forever. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = window.setTimeout(() => reject(new Error('Timed out')), ms);
    p.then(
      (v) => {
        window.clearTimeout(id);
        resolve(v);
      },
      (e) => {
        window.clearTimeout(id);
        reject(e);
      }
    );
  });
}
const NOW_RED = '#ef4444';
/** An agent that used the session within this long counts as connected. */
const AGENT_LIVE_MS = 5 * 60_000;

function ReadOnlyTodos({ data, onClose }: { data: TripData; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  const titleOf = useMemo(() => new Map(data.blocks.map((b) => [b.id, b.topic])), [data.blocks]);
  const groups = useMemo(() => {
    const m = new Map<string, Todo[]>();
    for (const t of data.todos) {
      const k = t.blockId && titleOf.has(t.blockId) ? t.blockId : '';
      m.set(k, [...(m.get(k) ?? []), t]);
    }
    return [...m.entries()];
  }, [data.todos, titleOf]);
  return (
    <div role="dialog" aria-modal="true" aria-label="Todos" data-testid="phone-todos" className="absolute inset-0 z-[70] flex flex-col bg-white">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-slate-200 px-3">
        <b className="flex-1 text-sm">Todos</b>
        <span className="rounded-md border border-slate-200 bg-slate-100 px-1.5 text-[10px] font-bold text-slate-600">View only</span>
        <button type="button" aria-label="Close todos" autoFocus onClick={onClose} className="grid h-10 w-10 place-items-center rounded-lg border-0 bg-transparent text-slate-600 cursor-pointer">
          <X className="w-5 h-5" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 pb-6">
        {data.todos.length === 0 && <p className="py-6 text-center text-sm text-slate-500">No todos.</p>}
        {groups.map(([k, list]) => (
          <section key={k || 'project'} className="mt-3.5">
            <h3 className="m-0 mb-1 text-[10.5px] font-bold uppercase tracking-wider text-slate-500">{k ? titleOf.get(k) : 'Whole trip'}</h3>
            <ul className="m-0 list-none p-0">
              {list.map((t) => (
                <li key={t.id} className={`flex items-center gap-2 py-1.5 text-[13px] ${t.done ? 'text-slate-500 line-through' : ''}`}>
                  <span aria-hidden className={`grid h-4 w-4 shrink-0 place-items-center rounded-[5px] border-[1.5px] ${t.done ? 'border-emerald-500 bg-emerald-500 text-white' : 'border-slate-400'}`}>
                    {t.done && <Check className="w-3 h-3" />}
                  </span>
                  <span className="sr-only">{t.done ? 'Done: ' : 'To do: '}</span>
                  {t.title}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

export function PhoneApp({ projectId }: { projectId: string }) {
  // The saved copy renders straight away; the network only ever replaces it.
  const [data, setData] = useState<TripData | null>(() => {
    const t = loadTrip(projectId);
    return t ? { project: t.project, blocks: t.blocks, hotels: t.hotels, todos: t.todos, currentVersionNum: t.currentVersionNum, savedAt: t.savedAt } : null;
  });
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [fetchFailed, setFetchFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [gone, setGone] = useState(false);
  const [persistFailed, setPersistFailed] = useState(false);
  const [bootNonce, setBootNonce] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [todosOpen, setTodosOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(() => loadSessionId(projectId));
  const [copiedId, setCopiedId] = useState<string | null>(() => loadCopiedId(projectId));
  // The user handed out an id that is no longer this phone's: the agent holding it lost access.
  const renewed = sessionId !== null && copiedId !== null && copiedId !== sessionId;
  const [mapView, setMapView] = useState<MapView | null>(null);
  // Age of the last agent visit when the snapshot arrived (server clock), and when it arrived (ours).
  const [agentSeen, setAgentSeen] = useState<{ ageMs: number; at: number } | null>(null);
  const loc = useLocationSharing(projectId);
  const youPos = useMemo(() => (loc.fix ? { lat: loc.fix.lat, lng: loc.fix.lng } : null), [loc.fix?.lat, loc.fix?.lng]);
  const [focus, setFocus] = useState<AgentFocus | null>(null);
  const [changed, setChanged] = useState<ChangedMap>(() => loadChanged(projectId));
  const [toast, setToast] = useState<{ text: string; n: number } | null>(null);
  // The highlight the user dismissed here: a snapshot still carrying it (composed before the
  // delete landed, or while offline) must not bring it back.
  const dismissedFocus = useRef<string | null>(null);
  const changedRef = useRef<ChangedMap>(changed);
  const focusRef = useRef<AgentFocus | null>(null);
  focusRef.current = focus;
  const blocksRef = useRef<TripBlock[] | null>(data?.blocks ?? null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const failures = useRef(0);
  const expiredCount = useRef(0);
  const lastSyncRef = useRef(0);

  const offline = !online || fetchFailed;

  // ---------- load + live updates ----------
  useEffect(() => {
    let cancelled = false;
    let unsub: (() => void) | null = null;
    setLoading(true);

    const apply = (snap: AppSnapshot, reason?: string) => {
      if (cancelled) return;
      const now = Date.now();
      const seen = snap.session?.lastAgentSeenAt ? Date.parse(snap.session.lastAgentSeenAt) : NaN;
      setAgentSeen(Number.isFinite(seen) && snap.serverNow ? { ageMs: Math.max(0, snap.serverNow - seen), at: now } : null);
      const f = snap.session?.agentFocus ?? null;
      setFocus(f && f.setAt === dismissedFocus.current ? null : f);
      // An agent visit changes nothing in the trip: skip re-rendering and re-saving it.
      if (reason === 'agent:seen') return;
      // What an agent wrote since the copy we had (also catches edits made while the app was closed).
      const prevBlocks = blocksRef.current;
      blocksRef.current = snap.blocks;
      if (prevBlocks && snap.latestVersionActor === 'agent') {
        const keys = agentChangedKeys(prevBlocks, snap.blocks);
        if (keys.length > 0) {
          const exists = new Set(snap.blocks.map((b) => `blk:${b.id}`));
          const m = mergeChanged(changedRef.current, keys, now, (k) => exists.has(k));
          changedRef.current = m;
          saveChanged(projectId, m);
          setChanged(m);
          setToast({ text: changeToast(keys.length), n: now });
        }
      }
      const next = { project: snap.project, blocks: snap.blocks, hotels: snap.hotels, todos: snap.todos ?? [], currentVersionNum: snap.currentVersionNum };
      setData({ ...next, savedAt: now });
      setFetchFailed(false);
      failures.current = 0;
      expiredCount.current = 0;
      lastSyncRef.current = now;
      setPersistFailed(!saveTrip(projectId, next, now).ok);
      rememberProject({ id: snap.project.id, name: snap.project.name }, false);
    };

    (async () => {
      try {
        const snap = await withTimeout(
          (async () => {
            const boot = await bootstrapSession(projectId);
            if (!cancelled) {
              saveSessionId(projectId, boot.session.sessionId);
              setSessionId(boot.session.sessionId);
            }
            return fetchSnapshot(projectId);
          })(),
          FETCH_TIMEOUT_MS
        );
        if (cancelled) return;
        apply(snap);
        setLoading(false);
        unsub = subscribeProjectEvents(projectId, {
          onSnapshot: apply,
          onStatus: () => {},
          onSessionExpired: () => {
            const delay = Math.min(60_000, 1500 * 2 ** expiredCount.current++);
            window.setTimeout(() => {
              if (!cancelled && navigator.onLine) setBootNonce((n) => n + 1);
            }, delay);
          },
          onProjectDeleted: () => {
            if (cancelled) return;
            forgetProject(projectId);
            forgetTrip(projectId);
            setData(null);
            setGone(true);
          },
        });
      } catch (err) {
        if (cancelled) return;
        setLoading(false);
        if (err instanceof ApiError && err.status === 404) {
          forgetProject(projectId);
          forgetTrip(projectId);
          setData(null);
          setGone(true);
          return;
        }
        setFetchFailed(true);
      }
    })();

    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [projectId, bootNonce]);

  // A failure that is not "the phone is offline" (server restart, captive portal, timeout) retries by itself.
  useEffect(() => {
    if (!fetchFailed || !online) return;
    const delay = RETRY_DELAYS_MS[Math.min(failures.current, RETRY_DELAYS_MS.length - 1)];
    failures.current += 1;
    const id = window.setTimeout(() => setBootNonce((n) => n + 1), delay);
    return () => window.clearTimeout(id);
  }, [fetchFailed, online, bootNonce]);

  useEffect(() => {
    const on = () => {
      setOnline(true);
      setBootNonce((n) => n + 1);
    };
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  // ---------- the clock: re-evaluated every 30 s and when the app comes back to the foreground ----------
  useEffect(() => {
    const tick = () => setNowMs(Date.now());
    const id = window.setInterval(tick, NOW_TICK_MS);
    const vis = () => {
      if (document.visibilityState !== 'visible') return;
      tick();
      // Resumed from sleep: the live stream may be dead, so pull the latest if our copy is old.
      if (navigator.onLine && Date.now() - lastSyncRef.current > STALE_AFTER_MS) setBootNonce((n) => n + 1);
    };
    document.addEventListener('visibilitychange', vis);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', vis);
    };
  }, []);

  // ---------- derived trip ----------
  const days = useMemo(() => (data ? buildPhoneDays(data.project, data.blocks, data.hotels) : []), [data]);
  const flat = useMemo(() => flattenNodes(days), [days]);
  const byKey = useMemo(() => new Map(flat.map((n) => [n.key, n])), [flat]);
  const tripTz = data?.project.homeTimezone ?? 'UTC';
  const now = useMemo(() => computeNowPosition(days, nowMs, tripTz), [days, nowMs, tripTz]);
  const inProgress = isTripInProgress(now);
  const phoneTzName = deviceTimezone();
  const tzNote = useMemo(() => (data ? timezoneNotice(tripTz, phoneTzName, nowMs) : null), [data, tripTz, phoneTzName, nowMs]);
  const todoCounts = useMemo(() => {
    const m = new Map<string, TodoCount>();
    for (const t of data?.todos ?? []) {
      if (!t.blockId) continue;
      const c = m.get(t.blockId) ?? { done: 0, total: 0 };
      c.total += 1;
      if (t.done) c.done += 1;
      m.set(t.blockId, c);
    }
    return m;
  }, [data?.todos]);
  const openTodos = (data?.todos ?? []).filter((t) => !t.done).length;

  // ---------- selection, sheet, current day (restored from the last visit) ----------
  const savedView = useRef(loadView(projectId));
  const [sheet, dispatch] = useReducer(sheetReducer, FOLDED, () => {
    const t = loadTrip(projectId);
    const v = savedView.current;
    if (!t || !v) return FOLDED;
    const keys = new Set([...t.blocks.map((b) => `blk:${b.id}`), ...t.hotels.map((h) => `hotel:${h.id}`)]);
    return normalizeSheet(v.sel, v.level, (k) => keys.has(k));
  });
  const [activeDay, setActiveDay] = useState(() => savedView.current?.dayIndex ?? 0);
  const restoredRef = useRef(Boolean(data));
  useEffect(() => {
    // First data arrived from the network (nothing was saved): apply the saved view now.
    if (restoredRef.current || !data) return;
    restoredRef.current = true;
    const v = savedView.current;
    if (v) dispatch({ type: 'restore', state: normalizeSheet(v.sel, v.level, (k) => byKey.has(k)) });
  }, [data, byKey]);

  // The selected item disappeared (edited on a computer): fold.
  useEffect(() => {
    if (data && sheet.sel && !byKey.has(sheet.sel)) dispatch({ type: 'fold' });
  }, [data, byKey, sheet.sel]);

  useEffect(() => {
    if (!data) return;
    saveView(projectId, { sel: sheet.sel, level: sheet.level, dayIndex: Math.min(activeDay, Math.max(0, days.length - 1)) });
  }, [projectId, data, sheet.sel, sheet.level, activeDay, days.length]);

  const prevSel = useRef<string | null>(null);
  useEffect(() => {
    const was = prevSel.current;
    prevSel.current = sheet.sel;
    if (was && !sheet.sel) {
      // the sheet just went inert: hand focus back to the row the user came from
      listRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(was)}"]`)?.focus({ preventScroll: true });
    }
  }, [sheet.sel]);

  const selNode = sheet.sel ? (byKey.get(sheet.sel) ?? null) : null;
  const selIndex = selNode ? flat.indexOf(selNode) : -1;

  const onStep = useCallback(
    (dir: -1 | 1) => {
      const next = flat[selIndex + dir];
      if (next) dispatch({ type: 'select', key: next.key });
    },
    [flat, selIndex]
  );

  // ---------- scrolling: day strip, scroll-spy, now button ----------
  const listRef = useRef<HTMLElement | null>(null);
  const chipsRef = useRef<HTMLElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const spyLockUntil = useRef(0);
  const rafRef = useRef(0);
  const [nowDir, setNowDir] = useState<'up' | 'down' | 'here' | null>(null);

  const sheetPx = useCallback(() => {
    const el = rootRef.current?.querySelector<HTMLElement>('[data-testid="phone-sheet"]');
    return el && sheet.level > 0 ? el.getBoundingClientRect().height : 0;
  }, [sheet.level]);

  const offlineNow = !online || fetchFailed;
  const { notifyScroll } = usePhoneReporting({
    projectId,
    sessionId,
    ready: Boolean(data) && sessionId !== null && !loading,
    online: !offlineNow,
    level: sheet.level,
    selKey: sheet.sel,
    activeDay,
    listRef,
    hiddenBottomPx: sheetPx,
    mapView,
    fix: loc.fix,
    locationState: loc.state,
  });

  const measure = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    // scroll-spy: the last day whose header has reached the top
    if (performance.now() >= spyLockUntil.current) {
      const sections = list.querySelectorAll<HTMLElement>('section[data-day]');
      let cur = 0;
      sections.forEach((s, i) => {
        if (s.offsetTop - list.scrollTop <= 48) cur = i;
      });
      if (sections.length > 0 && list.scrollTop > 0 && list.scrollTop + list.clientHeight >= list.scrollHeight - 2) cur = sections.length - 1;
      setActiveDay((d) => (d === cur ? d : cur));
    }
    const target = list.querySelector<HTMLElement>('[data-now-target]');
    if (!target) {
      setNowDir(null);
      return;
    }
    const lr = list.getBoundingClientRect();
    const r = target.getBoundingClientRect();
    const header = list.querySelector<HTMLElement>('h2')?.getBoundingClientRect().height ?? 40;
    const visBottom = lr.bottom - sheetPx();
    setNowDir(r.bottom < lr.top + header ? 'up' : r.top > visBottom ? 'down' : 'here');
  }, [sheetPx]);

  const onScroll = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(measure);
    notifyScroll();
  }, [measure, notifyScroll]);

  // keep the active chip in view
  useEffect(() => {
    const chip = chipsRef.current?.querySelector<HTMLElement>(`[data-chip="${activeDay}"]`);
    chip?.scrollIntoView?.({ inline: 'center', block: 'nearest' });
  }, [activeDay]);

  const smooth = () => (window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

  const jumpToDay = (i: number) => {
    const list = listRef.current;
    const sec = list?.querySelector<HTMLElement>(`section[data-day="${i}"]`);
    if (!list || !sec) return;
    setActiveDay(i);
    spyLockUntil.current = performance.now() + 700;
    window.setTimeout(measure, 720);
    list.scrollTo({ top: sec.offsetTop, behavior: smooth() });
  };

  const jumpToNow = useCallback(
    (behavior: ScrollBehavior) => {
      const list = listRef.current;
      const target = list?.querySelector<HTMLElement>('[data-now-target]');
      if (!list || !target) return;
      const lr = list.getBoundingClientRect();
      const r = target.getBoundingClientRect();
      const header = list.querySelector<HTMLElement>('h2')?.getBoundingClientRect().height ?? 40;
      const visible = lr.height - sheetPx() - header;
      spyLockUntil.current = performance.now() + 700;
      window.setTimeout(measure, 720);
      list.scrollTo({ top: list.scrollTop + (r.top - lr.top) - header - Math.max(0, (visible - r.height) / 3), behavior });
    },
    [sheetPx, measure]
  );

  // Open: jump to now if the trip is under way, else to the day we were on.
  const openedRef = useRef(false);
  useLayoutEffect(() => {
    if (openedRef.current || !data || days.length === 0) return;
    openedRef.current = true;
    const list = listRef.current;
    if (!list) return;
    if (list.querySelector('[data-now-target]')) jumpToNow('auto');
    else {
      const sec = list.querySelector<HTMLElement>(`section[data-day="${Math.min(activeDay, days.length - 1)}"]`);
      if (sec) list.scrollTop = sec.offsetTop;
    }
    measure();
  }, [data, days.length, activeDay, jumpToNow, measure]);

  // Re-measure when the pointer moves, the sheet changes size (after its animation) or the viewport resizes.
  useEffect(() => {
    measure();
    const id = window.setTimeout(measure, 320);
    return () => window.clearTimeout(id);
  }, [now, sheet.level, sheet.sel, days, measure]);
  useEffect(() => {
    window.addEventListener('resize', onScroll);
    return () => window.removeEventListener('resize', onScroll);
  }, [onScroll]);

  // Selecting an item keeps it above the sheet.
  useEffect(() => {
    if (!sheet.sel || sheet.level === 0 || sheet.level === 3) return;
    const id = window.setTimeout(() => {
      const list = listRef.current;
      const el = list?.querySelector<HTMLElement>(`[data-key="${CSS.escape(sheet.sel!)}"]`);
      if (!list || !el) return;
      const lr = list.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const header = list.querySelector<HTMLElement>('h2')?.getBoundingClientRect().height ?? 40;
      const bottom = lr.bottom - sheetPx() - 8;
      if (r.bottom > bottom) list.scrollBy({ top: r.bottom - bottom, behavior: smooth() });
      else if (r.top < lr.top + header) list.scrollBy({ top: r.top - lr.top - header - 8, behavior: smooth() });
    }, 300);
    return () => window.clearTimeout(id);
  }, [sheet.sel, sheet.level, sheetPx]);

  // ---------- header texts ----------
  const phoneTz = tzNote ? phoneTzName : null;
  const syncedAt = data ? clockLabel(data.savedAt, phoneTzName) : '';
  const syncLine = offline
    ? `Offline · saved copy ${syncedAt}`
    : persistFailed
      ? `Synced ${syncedAt} · not saved on this phone`
      : `Saved · synced ${syncedAt}`;

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 6000);
    return () => window.clearTimeout(id);
  }, [toast]);

  // A highlight past its expiry disappears here too, not only when the next snapshot arrives.
  const focusLive = focus && Date.parse(focus.expiresAt) > nowMs ? focus : null;
  const focusKeys = useMemo(() => new Set((focusLive?.nodeKeys ?? []).filter((k) => byKey.has(k))), [focusLive, byKey]);
  const changedKeys = useMemo(() => new Set(Object.keys(changed).filter((k) => byKey.has(k))), [changed, byKey]);
  const dismissFocus = useCallback(() => {
    dismissedFocus.current = focusRef.current?.setAt ?? null;
    setFocus(null);
    void dismissAgentFocus(projectId).catch(() => {});
  }, [projectId]);
  const onTapItem = (key: string) => {
    dispatch({ type: 'tap', key });
    if (focusKeys.has(key)) dismissFocus();
    if (changed[key] !== undefined) {
      const { [key]: _gone, ...rest } = changedRef.current;
      changedRef.current = rest;
      saveChanged(projectId, rest);
      setChanged(rest);
    }
  };
  const showFocus = () => {
    const first = flat.find((n) => focusKeys.has(n.key))?.key; // first in list order, not the agent's order
    const el = first ? listRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(first)}"]`) : null;
    el?.scrollIntoView({ block: 'center', behavior: smooth() });
  };

  const closeMenu = () => setMenuOpen(false);
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [menuOpen]);

  // ---------- states without data ----------
  if (!data) {
    return (
      <div data-testid="phone-app" className="flex h-dvh flex-col items-center justify-center gap-3 bg-slate-50 px-6 text-center text-sm text-slate-600">
        <TripCanvasIcon className="w-8 h-8" />
        {gone ? (
          <>
            <p className="m-0">This trip no longer exists.</p>
            <a href="/" className="text-blue-700">Go to your trips</a>
          </>
        ) : loading && !fetchFailed ? (
          <p className="m-0">Loading trip…</p>
        ) : (
          <>
            <p data-testid="phone-load-error" className="m-0">Can’t load this trip. You’re offline and nothing is saved on this phone yet.</p>
            <button type="button" onClick={() => setBootNonce((n) => n + 1)} className="h-11 rounded-xl border border-slate-300 bg-white px-4 font-semibold cursor-pointer">
              Try again
            </button>
          </>
        )}
      </div>
    );
  }

  const onScreenText = `${sheet.level === 3 ? 'Details' : sheet.level === 2 ? 'Map' : 'List'} · Day ${Math.min(activeDay, Math.max(0, days.length - 1)) + 1}`;
  const nowText =
    now.status === 'in'
      ? `In progress: ${byKey.get(now.nodeKey)?.title ?? ''} · ${clockLabel(nowMs, tripTz)}`
      : now.status === 'gap'
        ? `Between stops · ${clockLabel(nowMs, tripTz)}`
        : `Not during the trip · ${clockLabel(nowMs, tripTz)}`;
  const bottomPad = sheet.level === 0 ? 'env(safe-area-inset-bottom)' : `calc(${SHEET_HEIGHT[sheet.level]} + 8px)`;
  const dayNodes = selNode ? (days[selNode.dayIndex]?.nodes ?? []) : [];
  const showNowBtn = inProgress && sheet.level !== 3 && nowDir !== null;
  const nowBottom = `calc(${SHEET_HEIGHT[sheet.level]} + 12px + env(safe-area-inset-bottom))`;

  return (
    <div ref={rootRef} data-testid="phone-app" className="relative flex h-dvh flex-col overflow-hidden bg-white text-slate-900" onClick={menuOpen ? closeMenu : undefined}>
      <header data-testid="phone-header" className="z-30 flex h-11 shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-2.5">
        <TripCanvasIcon className="w-6 h-6 shrink-0" />
        <div className="min-w-0 flex-1 leading-[1.15]">
          <b className="block truncate text-sm">{data.project.name}</b>
          <small data-testid="sync-line" className="flex items-center gap-1 whitespace-nowrap text-[10.5px] text-slate-500">
            <i aria-hidden className={`h-1.5 w-1.5 rounded-full ${offline ? 'bg-amber-500' : 'bg-emerald-500'}`} />
            <span className="truncate">{syncLine}</span>
          </small>
        </div>
        <span data-testid="view-only-tag" className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-slate-600">
          <Eye className="w-3 h-3" />
          View
        </span>
        <button
          type="button"
          aria-label="Talk to an agent"
          data-testid="agent-btn"
          onClick={() => {
            setMenuOpen(false);
            setAgentOpen(true);
          }}
          className="inline-flex h-9 shrink-0 items-center gap-1 rounded-full border border-blue-200 bg-blue-50 px-2.5 text-xs font-bold text-blue-700 cursor-pointer"
        >
          <MessageSquare className="w-3.5 h-3.5" />
          Agent
          {agentSeen !== null && agentSeen.ageMs + Math.max(0, nowMs - agentSeen.at) < AGENT_LIVE_MS && <i data-testid="agent-live" aria-label="agent connected" className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}
        </button>
        <button
          type="button"
          aria-label="Menu"
          aria-expanded={menuOpen}
          data-testid="phone-menu-btn"
          onClick={(e) => {
            e.stopPropagation();
            setMenuOpen((v) => !v);
          }}
          className="grid h-10 w-10 shrink-0 place-items-center rounded-lg border-0 bg-transparent text-slate-600 cursor-pointer"
        >
          <MoreVertical className="w-4 h-4" />
        </button>
      </header>

      {menuOpen && (
        <div
          role="menu"
          data-testid="phone-menu"
          onClick={(e) => e.stopPropagation()}
          className="absolute right-2 top-11 z-[60] w-64 rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl"
        >
          <button
            type="button"
            role="menuitem"
            data-testid="refresh-now"
            disabled={!online}
            onClick={() => {
              closeMenu();
              failures.current = 0;
              setBootNonce((n) => n + 1);
            }}
            className="flex min-h-11 w-full items-start gap-2 rounded-lg border-0 bg-transparent p-2 text-left text-[12.5px] cursor-pointer disabled:cursor-default disabled:opacity-45"
          >
            <RefreshCw className={`mt-0.5 h-4 w-4 shrink-0 ${loading ? 'animate-spin' : ''}`} />
            <span>
              Refresh now
              <small className="block text-[11px] text-slate-500">{!online ? 'Needs a connection' : fetchFailed ? 'Server unreachable: tap to retry' : 'Pull the latest from the server'}</small>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="open-todos"
            onClick={() => {
              closeMenu();
              setTodosOpen(true);
            }}
            className="flex min-h-11 w-full items-start gap-2 rounded-lg border-0 bg-transparent p-2 text-left text-[12.5px] cursor-pointer"
          >
            <ListChecks className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              Todos
              <small className="block text-[11px] text-slate-500">{openTodos} open · view only</small>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="menu-agent"
            onClick={() => {
              closeMenu();
              setAgentOpen(true);
            }}
            className="flex min-h-11 w-full items-start gap-2 rounded-lg border-0 bg-transparent p-2 text-left text-[12.5px] cursor-pointer"
          >
            <MessageSquare className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              Talk to an agent
              <small className="block text-[11px] text-slate-500">Share this trip’s session id</small>
            </span>
          </button>
          <hr className="my-1 border-0 border-t border-slate-100" />
          <p className="m-0 p-2 text-[11.5px] text-slate-500">Editing: ask an agent, or open this trip on a computer.</p>
        </div>
      )}

      {offline && (
        <div data-testid="offline-banner" role="status" className="flex shrink-0 items-center gap-1.5 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[11.5px] text-amber-700">
          <WifiOff className="w-3.5 h-3.5 shrink-0" />
          Offline — showing the copy saved at {syncedAt}
        </div>
      )}

      {tzNote && (
        <div data-testid="tz-strip" role="note" className="flex shrink-0 items-center gap-1.5 border-b border-indigo-200 bg-indigo-50 px-3 py-1 text-[11px] text-indigo-900">
          <Clock className="w-3.5 h-3.5 shrink-0" />
          {tzNote.text}
        </div>
      )}

      {focusKeys.size > 0 && (
        <div data-testid="agent-focus-banner" role="status" className="flex shrink-0 items-center gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[12px] text-amber-900">
          <Crosshair className="w-3.5 h-3.5 shrink-0" />
          <span className="min-w-0 flex-1">
            <b>Claude:</b> {focusLive?.message || 'this is the one I mean.'}
          </span>
          <button type="button" data-testid="agent-focus-show" onClick={showFocus} className="h-9 shrink-0 rounded-lg border border-amber-300 bg-white px-2.5 text-[11.5px] font-semibold cursor-pointer">
            Show
          </button>
          <button type="button" aria-label="Dismiss highlight" data-testid="agent-focus-dismiss" onClick={dismissFocus} className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border-0 bg-transparent cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <nav
        ref={chipsRef}
        aria-label="Days"
        data-testid="day-strip"
        className="z-20 flex h-11 shrink-0 gap-1.5 overflow-x-auto border-b border-slate-200 bg-slate-50 px-2.5 py-[7px]"
        style={{ scrollbarWidth: 'none' }}
      >
        {days.map((d) => (
          <button
            key={d.date}
            type="button"
            data-chip={d.index}
            data-testid={`day-chip-${d.index}`}
            aria-current={activeDay === d.index ? 'true' : undefined}
            onClick={() => jumpToDay(d.index)}
            className={`inline-flex h-[30px] shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold cursor-pointer ${
              activeDay === d.index ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white text-slate-600'
            }`}
          >
            Day {d.index + 1}
            {inProgress && now.status !== 'outside' && now.dayIndex === d.index && (
              <i data-testid="day-chip-now" aria-label="today" className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: NOW_RED }} />
            )}
            <small className={`text-[11px] font-medium ${activeDay === d.index ? 'text-slate-300' : 'text-slate-500'}`}>
              {formatNiceDate(d.date).replace(/^[A-Za-z]+,\s*/, '')}
            </small>
          </button>
        ))}
      </nav>

      <PhoneList
        days={days}
        selKey={sheet.sel}
        now={now}
        nowMs={nowMs}
        tripTz={tripTz}
        phoneTz={phoneTz}
        todoCounts={todoCounts}
        onTap={onTapItem}
        focusKeys={focusKeys}
        changedKeys={changedKeys}
        scrollRef={listRef}
        onScroll={onScroll}
        bottomPad={bottomPad}
      />

      {showNowBtn && (
        <button
          type="button"
          data-testid="now-btn"
          data-dir={nowDir}
          onClick={() => jumpToNow(window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth')}
          className={`phone-motion absolute right-3 z-[35] inline-flex h-11 items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-bold cursor-pointer ${
            nowDir === 'here' ? 'border border-red-200 bg-white text-red-500 shadow-md' : 'border-0 text-white shadow-lg'
          }`}
          style={{ bottom: nowBottom, transition: 'bottom .28s ease', ...(nowDir === 'here' ? {} : { background: NOW_RED }) }}
        >
          {nowDir === 'up' ? <ArrowUp className="w-4 h-4" /> : nowDir === 'down' ? <ArrowDown className="w-4 h-4" /> : <Crosshair className="w-4 h-4" />}
          Now · {clockLabel(nowMs, tripTz)}
        </button>
      )}

      <PhoneSheet
        level={sheet.level}
        node={selNode}
        dayNodes={dayNodes}
        hasPrev={selIndex > 0}
        hasNext={selIndex >= 0 && selIndex < flat.length - 1}
        offline={offline}
        todos={data.todos}
        dispatch={dispatch}
        onStep={onStep}
        onSelectKey={(key) => dispatch({ type: 'select', key })}
        onMapView={setMapView}
        youPos={youPos}
      />

      {agentOpen && (
        <AgentSheet
          sessionId={sessionId}
          projectId={projectId}
          offline={offline}
          renewed={renewed}
          sees={{ selection: selNode?.title ?? null, onScreen: onScreenText, tripNow: nowText }}
          onClose={() => setAgentOpen(false)}
          agentSeenAgoMs={agentSeen ? agentSeen.ageMs + Math.max(0, nowMs - agentSeen.at) : null}
          location={{ on: loc.enabled, state: loc.state, set: loc.set }}
          onReset={async () => {
            const { session } = await resetSession(projectId);
            saveSessionId(projectId, session.sessionId);
            setSessionId(session.sessionId);
            clearCopiedId(projectId);
            setCopiedId(null);
            setAgentSeen(null);
            setBootNonce((n) => n + 1); // reconnect the live stream as the new session
          }}
          onCopied={(id) => {
            saveCopiedId(projectId, id);
            setCopiedId(id);
          }}
        />
      )}
      {toast && (
        <div data-testid="agent-toast" role="status" className="absolute left-3 right-3 top-14 z-[65] rounded-xl bg-slate-900 px-3 py-2 text-center text-[12.5px] font-semibold text-white shadow-lg">
          {toast.text}
        </div>
      )}
      {todosOpen && <ReadOnlyTodos data={data} onClose={() => setTodosOpen(false)} />}
    </div>
  );
}

/**
 * A saved copy that no longer matches what the code expects must not brick the phone view:
 * drop it and start from the network.
 */
export class PhoneBoundary extends Component<{ projectId: string }, { failed: boolean; attempt: number }> {
  state = { failed: false, attempt: 0 };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    forgetTrip(this.props.projectId);
  }
  render() {
    if (this.state.failed) {
      return (
        <div data-testid="phone-crashed" className="flex h-dvh flex-col items-center justify-center gap-3 bg-slate-50 px-6 text-center text-sm text-slate-600">
          <p className="m-0">Something went wrong showing this trip. The saved copy was cleared.</p>
          <button type="button" onClick={() => this.setState((s) => ({ failed: false, attempt: s.attempt + 1 }))} className="h-11 rounded-xl border border-slate-300 bg-white px-4 font-semibold cursor-pointer">
            Reload trip
          </button>
        </div>
      );
    }
    return <PhoneApp key={this.state.attempt} projectId={this.props.projectId} />;
  }
}
