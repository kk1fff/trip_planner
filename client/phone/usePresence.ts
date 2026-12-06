import { useCallback, useEffect, useRef } from 'react';
import { patchSessionState, putSessionPresence } from '../api';
import { deviceTimezone } from '../../shared/tripNow.js';
import type { SheetLevel } from './sheet';
import {
  PRESENCE_CHANGE_DELAY_MS,
  PRESENCE_HEARTBEAT_MS,
  PRESENCE_MIN_GAP_MS,
  PRESENCE_SCROLL_DELAY_MS,
  buildReport,
  chooseFix,
  signature,
  visibleRange,
  type Box,
  type Fix,
  type LocationState,
  type MapView,
} from './presence';

interface Args {
  projectId: string;
  sessionId: string | null;
  /** True once the session exists and a trip is on screen. */
  ready: boolean;
  online: boolean;
  level: SheetLevel;
  selKey: string | null;
  activeDay: number;
  /** The scrolling list and the pixels at its bottom hidden by the sheet. */
  listRef: React.MutableRefObject<HTMLElement | null>;
  hiddenBottomPx: () => number;
  mapView: MapView | null;
  fix: Fix | null;
  locationState: LocationState;
}

/** First/last item key inside the list's visible part. */
export function readVisibleRange(list: HTMLElement | null, hiddenBottom: number) {
  if (!list) return { first: null, last: null };
  const lr = list.getBoundingClientRect();
  const header = list.querySelector<HTMLElement>('h2')?.getBoundingClientRect().height ?? 0;
  const boxes: Box[] = [];
  list.querySelectorAll<HTMLElement>('[data-key]').forEach((el) => {
    const r = el.getBoundingClientRect();
    boxes.push({ key: el.dataset.key as string, top: r.top, bottom: r.bottom });
  });
  return visibleRange(boxes, lr.top + header, lr.bottom - hiddenBottom);
}

/**
 * Tells the server what is selected and what is on screen, so an agent holding this session's id
 * can see what the user sees. Reports are debounced and spaced out; they never block the UI and
 * failures are ignored (the next change or the heartbeat tries again).
 */
export function usePhoneReporting(a: Args): { notifyScroll: () => void } {
  const ref = useRef(a);
  ref.current = a;
  const lastSig = useRef('');
  const lastSentAt = useRef(0);
  const timer = useRef<number | null>(null);
  const backgrounded = useRef(false);
  const lastFix = useRef<Fix | null>(null);
  const selSent = useRef<string | null | undefined>(undefined);

  const send = useCallback((force: boolean) => {
    const c = ref.current;
    if (!c.ready || !c.online) return;
    const fix = chooseFix(lastFix.current, c.fix, Date.now());
    lastFix.current = fix;
    const report = buildReport({
      level: c.level,
      dayIndex: c.activeDay,
      range: readVisibleRange(c.listRef.current, c.hiddenBottomPx()),
      map: c.mapView,
      background: backgrounded.current,
      online: c.online,
      timezone: deviceTimezone(),
      now: Date.now(),
      fix,
      locationState: c.locationState,
    });
    const sig = signature(report);
    if (!force && sig === lastSig.current) return;
    lastSig.current = sig;
    lastSentAt.current = Date.now();
    putSessionPresence(c.projectId, report).catch(() => {
      lastSig.current = ''; // try again on the next trigger
    });
  }, []);

  const schedule = useCallback(
    (delay: number, force = false) => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      const wait = Math.max(delay, lastSentAt.current + PRESENCE_MIN_GAP_MS - Date.now());
      timer.current = window.setTimeout(() => {
        timer.current = null;
        send(force);
      }, wait);
    },
    [send]
  );

  const notifyScroll = useCallback(() => schedule(PRESENCE_SCROLL_DELAY_MS), [schedule]);

  // Discrete changes: selection, sheet level, day, map view, connectivity.
  useEffect(() => {
    if (!a.ready) return;
    schedule(PRESENCE_CHANGE_DELAY_MS);
  }, [a.ready, a.online, a.level, a.selKey, a.activeDay, a.mapView, a.fix, a.locationState, schedule]);

  // A new session (the old one lapsed or was reset) knows nothing yet: send everything again.
  useEffect(() => {
    lastSig.current = '';
    selSent.current = undefined;
    if (a.sessionId) schedule(0, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [a.sessionId]);

  // Back online: tell the server straight away rather than at the next heartbeat.
  const wasOnline = useRef(true);
  useEffect(() => {
    if (a.online && !wasOnline.current) schedule(PRESENCE_CHANGE_DELAY_MS, true);
    wasOnline.current = a.online;
  }, [a.online, schedule]);

  // Selection feeds the same session fields the desktop uses, so tools like augment_block act on it.
  useEffect(() => {
    if (!a.ready || !a.online) return;
    if (selSent.current === a.selKey) return;
    const id = window.setTimeout(() => {
      selSent.current = a.selKey;
      const blockId = a.selKey?.startsWith('blk:') ? a.selKey.slice(4) : null;
      patchSessionState(a.projectId, { selectedNodes: a.selKey ? [a.selKey] : [], activeBlockId: blockId }).catch(() => {
        selSent.current = undefined;
      });
    }, 300);
    return () => window.clearTimeout(id);
  }, [a.ready, a.online, a.selKey, a.projectId]);

  // Heartbeat while visible, and the foreground/background switch.
  useEffect(() => {
    if (!a.ready) return;
    const beat = window.setInterval(() => {
      if (document.visibilityState === 'visible') send(true);
    }, PRESENCE_HEARTBEAT_MS);
    const vis = () => {
      backgrounded.current = document.visibilityState !== 'visible';
      schedule(0, true); // still honours the minimum gap, so the server's limit never drops it
    };
    document.addEventListener('visibilitychange', vis);
    return () => {
      window.clearInterval(beat);
      document.removeEventListener('visibilitychange', vis);
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, [a.ready, send, schedule]);

  return { notifyScroll };
}
