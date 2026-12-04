import type { DayHotel, TripBlock } from '../shared/types';
import { utcMsToZonedParts, zonedLocalToUtcMs } from '../shared/timezone';

/** A location that is drawn on the map but not (yet) part of the trip. */
export interface MapCandidate {
  lat: number;
  lng: number;
  label: string;
  address: string;
  /** 'locate' = pending location of the block form; 'finder' = reverse "find a day" flow. */
  source: 'locate' | 'finder';
}

export interface DayFit {
  dateStr: string;
  /** Nothing scheduled with coordinates that day. */
  empty: boolean;
  /** Extra distance (km) the best insertion point adds to the day's route. */
  extraKm: number;
  /** Straight-line distance to the closest stop of that day. */
  nearestKm: number | null;
  nearestLabel: string | null;
  prevLabel: string | null;
  nextLabel: string | null;
  /** Free minutes around the best insertion point. */
  gapMin: number;
  suggestStartUtc: number;
  suggestEndUtc: number;
  /** Stops the candidate would sit between (drawn as dashed links on the map). */
  neighbors: Array<{ lat: number; lng: number }>;
  /** Selection keys of the whole day, in order, for showing its route on the map. */
  nodeKeys: string[];
  score: number;
  stopCount: number;
}

export function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLng = ((bLng - aLng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

interface SeqNode {
  key: string;
  label: string;
  lat: number;
  lng: number;
  startUtc?: number;
  endUtc?: number;
}

const DAY_START_MIN = 8 * 60;
const DAY_END_MIN = 22 * 60;
const MIN_COMFORTABLE_GAP = 45;
const DEFAULT_VISIT_MIN = 60;

/** MOCK heuristic: rank days by detour + free time. Real routing/opening hours would refine it. */
export function computeDayFits(
  cand: { lat: number; lng: number },
  blocks: TripBlock[],
  hotels: DayHotel[],
  dates: string[],
  tz: string
): DayFit[] {
  const fits: DayFit[] = [];
  for (const dateStr of dates) {
    const dayStart = zonedLocalToUtcMs(dateStr, DAY_START_MIN, tz);
    const dayEnd = zonedLocalToUtcMs(dateStr, DAY_END_MIN, tz);

    const seq: SeqNode[] = [];
    const hs = hotels.find((h) => h.slot === 'start' && h.localDate === dateStr);
    if (hs && hs.lat !== null && hs.lng !== null) {
      seq.push({ key: `hotel:${hs.id}`, label: hs.name, lat: hs.lat, lng: hs.lng });
    }
    blocks
      .filter(
        (b) =>
          b.kind === 'activity' &&
          b.lat !== null &&
          b.lng !== null &&
          utcMsToZonedParts(b.startUtc, tz).dateStr === dateStr
      )
      .sort((a, b) => a.startUtc - b.startUtc)
      .forEach((b) =>
        seq.push({
          key: `blk:${b.id}`,
          label: b.topic,
          lat: b.lat!,
          lng: b.lng!,
          startUtc: b.startUtc,
          endUtc: b.endUtc,
        })
      );
    const he = hotels.find((h) => h.slot === 'end' && h.localDate === dateStr);
    if (he && he.lat !== null && he.lng !== null) {
      seq.push({ key: `hotel:${he.id}`, label: he.name, lat: he.lat, lng: he.lng });
    }

    const stopCount = seq.filter((n) => n.key.startsWith('blk:')).length;
    if (seq.length === 0) {
      fits.push({
        dateStr,
        empty: true,
        extraKm: 0,
        nearestKm: null,
        nearestLabel: null,
        prevLabel: null,
        nextLabel: null,
        gapMin: Math.round((dayEnd - dayStart) / 60000),
        suggestStartUtc: zonedLocalToUtcMs(dateStr, 10 * 60, tz),
        suggestEndUtc: zonedLocalToUtcMs(dateStr, 10 * 60 + DEFAULT_VISIT_MIN, tz),
        neighbors: [],
        nodeKeys: [],
        score: 4, // neutral: free, but nothing nearby to build a route around
        stopCount: 0,
      });
      continue;
    }

    const d = (n: SeqNode) => haversineKm(cand.lat, cand.lng, n.lat, n.lng);
    let nearest = seq[0];
    for (const n of seq) if (d(n) < d(nearest)) nearest = n;

    let best: { i: number; extra: number; gap: number; score: number } | null = null;
    for (let i = 0; i <= seq.length; i++) {
      const a = i > 0 ? seq[i - 1] : null;
      const b = i < seq.length ? seq[i] : null;
      const extra =
        a && b
          ? d(a) + d(b) - haversineKm(a.lat, a.lng, b.lat, b.lng)
          : a
            ? d(a)
            : b
              ? d(b)
              : 0;
      const prevEnd = a?.endUtc ?? dayStart;
      const nextStart = b?.startUtc ?? dayEnd;
      const gap = Math.max(0, Math.round((nextStart - prevEnd) / 60000));
      const score = extra + (gap < MIN_COMFORTABLE_GAP ? 3 : 0);
      if (!best || score < best.score) best = { i, extra, gap, score };
    }
    const b0 = best!;
    const a = b0.i > 0 ? seq[b0.i - 1] : null;
    const b = b0.i < seq.length ? seq[b0.i] : null;
    const prevEnd = a?.endUtc ?? dayStart;
    const nextStart = b?.startUtc ?? dayEnd;
    const start = prevEnd;
    const end = Math.max(start + 15 * 60000, Math.min(start + DEFAULT_VISIT_MIN * 60000, nextStart));

    fits.push({
      dateStr,
      empty: false,
      extraKm: b0.extra,
      nearestKm: d(nearest),
      nearestLabel: nearest.label,
      prevLabel: a?.label ?? null,
      nextLabel: b?.label ?? null,
      gapMin: b0.gap,
      suggestStartUtc: start,
      suggestEndUtc: end,
      neighbors: [a, b].filter((n): n is SeqNode => Boolean(n)).map((n) => ({ lat: n.lat, lng: n.lng })),
      nodeKeys: seq.map((n) => n.key),
      score: b0.score,
      stopCount,
    });
  }
  return fits.sort((x, y) => x.score - y.score);
}

/** An unsaved block proposed from the Find-a-day flow: shown as a draft until kept or reverted. */
export interface DraftPlacement {
  fit: DayFit;
  label: string;
  address: string;
  lat: number;
  lng: number;
  startUtc: number;
  endUtc: number;
}

export const DRAFT_BLOCK_ID = 'draft_pending';
