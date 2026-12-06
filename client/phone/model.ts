import type { DayHotel, Project, ResolvedEndpoint, TripBlock } from '../../shared/types';
import { resolveTransitionEndpoints, utcMsToZonedParts } from '../../shared/timezone';

export type PhoneNodeKind = 'hotel-start' | 'hotel-end' | 'activity' | 'transition';

export interface PhoneNode {
  /** Selection key, the same format the desktop session uses: `blk:<id>` or `hotel:<id>`. */
  key: string;
  kind: PhoneNodeKind;
  dayIndex: number;
  date: string;
  title: string;
  block?: TripBlock;
  hotel?: DayHotel;
  /** Epoch ms; null for a flexible (untimed) hotel. */
  startUtc: number | null;
  endUtc: number | null;
  /** Wall-clock labels in the trip timezone ('' when not set). */
  startLabel: string;
  endLabel: string;
  lat: number | null;
  lng: number | null;
  /** 1-based number of an activity within its day. */
  ordinal: number | null;
  /** Transitions only: the stops either side. */
  from?: ResolvedEndpoint;
  to?: ResolvedEndpoint;
}

export interface PhoneDay {
  index: number;
  date: string;
  nodes: PhoneNode[];
  stopCount: number;
}

function hhmm(utcMs: number, tz: string): string {
  const p = utcMsToZonedParts(utcMs, tz);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

/**
 * The trip as one linear list per day: start hotel, blocks (activities and transitions) in time
 * order, end hotel. Blocks belong to the day they start on in the trip's home timezone. A block
 * that starts on a date the project does not list is not shown.
 */
export function buildPhoneDays(project: Project, blocks: TripBlock[], hotels: DayHotel[]): PhoneDay[] {
  const tz = project.homeTimezone;
  const byDate = new Map<string, TripBlock[]>();
  for (const b of blocks) {
    const d = utcMsToZonedParts(b.startUtc, tz).dateStr;
    const list = byDate.get(d);
    if (list) list.push(b);
    else byDate.set(d, [b]);
  }

  return project.dates.map((date, index) => {
    const nodes: PhoneNode[] = [];
    const startHotel = hotels.find((h) => h.slot === 'start' && h.localDate === date);
    const endHotel = hotels.find((h) => h.slot === 'end' && h.localDate === date);
    const hotelNode = (h: DayHotel, kind: 'hotel-start' | 'hotel-end'): PhoneNode => ({
      key: `hotel:${h.id}`,
      kind,
      dayIndex: index,
      date,
      title: h.name || h.location || 'Hotel',
      hotel: h,
      startUtc: h.instantUtc,
      endUtc: null,
      startLabel: h.localTime || '',
      endLabel: '',
      lat: h.lat,
      lng: h.lng,
      ordinal: null,
    });
    if (startHotel) nodes.push(hotelNode(startHotel, 'hotel-start'));

    const dayBlocks = (byDate.get(date) ?? [])
      .slice()
      .sort((a, b) => a.startUtc - b.startUtc || a.endUtc - b.endUtc || a.id.localeCompare(b.id));
    let ordinal = 0;
    for (const b of dayBlocks) {
      const isTr = b.kind === 'transition';
      const node: PhoneNode = {
        key: `blk:${b.id}`,
        kind: isTr ? 'transition' : 'activity',
        dayIndex: index,
        date,
        title: b.topic || (isTr ? 'Transition' : 'Untitled'),
        block: b,
        startUtc: b.startUtc,
        endUtc: b.endUtc,
        startLabel: hhmm(b.startUtc, tz),
        endLabel: hhmm(b.endUtc, tz),
        lat: b.lat,
        lng: b.lng,
        ordinal: isTr ? null : ++ordinal,
      };
      if (isTr) {
        const { from, to } = resolveTransitionEndpoints(project, blocks, hotels, b);
        node.from = from;
        node.to = to;
      }
      nodes.push(node);
    }
    if (endHotel) nodes.push(hotelNode(endHotel, 'hotel-end'));
    return { index, date, nodes, stopCount: ordinal };
  });
}

/** Every node of every day, in display order. */
export function flattenNodes(days: PhoneDay[]): PhoneNode[] {
  return days.flatMap((d) => d.nodes);
}
