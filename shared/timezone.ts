import type {
  DayHotel,
  HotelTzPolicy,
  Project,
  ResolvedEndpoint,
  TravelMode,
  TripBlock,
} from './types.js';

export interface TimezoneOption {
  id: string;
  label: string;
}

export const COMMON_TIMEZONES: TimezoneOption[] = [
  { id: 'Asia/Tokyo', label: 'Tokyo (Asia/Tokyo)' },
  { id: 'America/Los_Angeles', label: 'Los Angeles (America/Los_Angeles)' },
  { id: 'America/New_York', label: 'New York (America/New_York)' },
  { id: 'America/Chicago', label: 'Chicago (America/Chicago)' },
  { id: 'Europe/London', label: 'London (Europe/London)' },
  { id: 'Europe/Paris', label: 'Paris (Europe/Paris)' },
  { id: 'Asia/Shanghai', label: 'Shanghai (Asia/Shanghai)' },
  { id: 'Asia/Taipei', label: 'Taipei (Asia/Taipei)' },
  { id: 'Asia/Seoul', label: 'Seoul (Asia/Seoul)' },
  { id: 'Asia/Singapore', label: 'Singapore (Asia/Singapore)' },
  { id: 'Australia/Sydney', label: 'Sydney (Australia/Sydney)' },
  { id: 'Pacific/Honolulu', label: 'Honolulu (Pacific/Honolulu)' },
  { id: 'UTC', label: 'UTC' },
];

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimezone(tz: string | undefined | null, fallback = 'Asia/Tokyo'): string {
  if (tz && isValidTimezone(tz)) return tz;
  return isValidTimezone(fallback) ? fallback : 'UTC';
}

export function getTodayDateStr(timeZone = 'UTC'): string {
  return utcMsToZonedParts(Date.now(), normalizeTimezone(timeZone, 'UTC')).dateStr;
}

export function addDaysIso(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

export function formatNiceDate(isoDate: string): string {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate || 'No date';
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export function formatMinutes(minutes: number): string {
  const clamped = ((Math.round(minutes) % 1440) + 1440) % 1440;
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function parseTimeToMinutes(value: string | number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.min(1440, Math.round(value)));
  }
  const str = String(value).trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(str);
  if (!match) {
    throw new Error(`Invalid time format "${str}". Expected HH:MM.`);
  }
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 24 || m < 0 || m > 59 || (h === 24 && m > 0)) {
    throw new Error(`Time out of range: "${str}".`);
  }
  return h * 60 + m;
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dateStr: string;
  minutes: number;
}

export function utcMsToZonedParts(utcMs: number, timeZone: string): ZonedParts {
  const tz = normalizeTimezone(timeZone, 'UTC');
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(new Date(utcMs));
  const getNum = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const year = getNum('year');
  const month = getNum('month');
  const day = getNum('day');
  let hour = getNum('hour');
  if (hour === 24) hour = 0;
  const minute = getNum('minute');
  const dateStr = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return {
    year,
    month,
    day,
    hour,
    minute,
    dateStr,
    minutes: hour * 60 + minute,
  };
}

/**
 * Compute offset in minutes such that: localWallTimeAsUtcMs - offsetMinutes*60000 = actualUtcMs
 * e.g., Asia/Tokyo (UTC+9) -> +540, America/Los_Angeles (PDT, UTC-7) -> -420
 */
export function getTimezoneOffsetMinutes(timeZone: string, referenceUtcMs: number): number {
  const p = utcMsToZonedParts(referenceUtcMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
  const refTrunc = Math.floor(referenceUtcMs / 60000) * 60000;
  return Math.round((asUtc - refTrunc) / 60000);
}

/**
 * Convert local wall date ('YYYY-MM-DD') + minutes from midnight in an IANA timezone -> UTC epoch ms.
 * Two-pass adjustment ensures DST transitions resolve cleanly.
 */
export function zonedLocalToUtcMs(dateStr: string, minutes: number, timeZone: string): number {
  const tz = normalizeTimezone(timeZone, 'UTC');
  const [y, m, d] = dateStr.split('-').map(Number);
  const h = Math.floor(minutes / 60);
  const min = minutes % 60;
  const guessUtc = Date.UTC(y, m - 1, d, h, min, 0, 0);
  const off1 = getTimezoneOffsetMinutes(tz, guessUtc);
  const cand1 = guessUtc - off1 * 60000;
  const off2 = getTimezoneOffsetMinutes(tz, cand1);
  return guessUtc - off2 * 60000;
}

export function getTimezoneShortName(timeZone: string, referenceUtcMs = Date.now()): string {
  const tz = normalizeTimezone(timeZone, 'UTC');
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      timeZoneName: 'short',
    }).formatToParts(new Date(referenceUtcMs));
    return parts.find((p) => p.type === 'timeZoneName')?.value ?? tz;
  } catch {
    return tz;
  }
}

export interface ProjectedBlockSegment {
  block: TripBlock;
  dateStr: string;
  startMin: number;
  endMin: number;
  part: 'single' | 'start' | 'cont';
}

export function projectBlockSegments(block: TripBlock, displayTz: string): ProjectedBlockSegment[] {
  const startL = utcMsToZonedParts(block.startUtc, displayTz);
  const endMinusOne = utcMsToZonedParts(Math.max(block.startUtc, block.endUtc - 1), displayTz);
  const endExact = utcMsToZonedParts(block.endUtc, displayTz);

  if (startL.dateStr === endMinusOne.dateStr) {
    const endMin = endExact.dateStr !== startL.dateStr ? 1440 : endExact.minutes;
    return [
      {
        block,
        dateStr: startL.dateStr,
        startMin: startL.minutes,
        endMin: Math.max(startL.minutes + 15, endMin),
        part: 'single',
      },
    ];
  }

  // Block crosses midnight in displayTz -> split across adjacent date columns
  const segments: ProjectedBlockSegment[] = [
    {
      block,
      dateStr: startL.dateStr,
      startMin: startL.minutes,
      endMin: 1440,
      part: 'start',
    },
  ];
  // Intermediate full days if multi-day span
  let curDate = addDaysIso(startL.dateStr, 1);
  while (curDate < endMinusOne.dateStr) {
    segments.push({
      block,
      dateStr: curDate,
      startMin: 0,
      endMin: 1440,
      part: 'cont',
    });
    curDate = addDaysIso(curDate, 1);
  }
  const tailEnd = endExact.dateStr !== endMinusOne.dateStr ? 1440 : Math.max(15, endExact.minutes);
  segments.push({
    block,
    dateStr: endMinusOne.dateStr,
    startMin: 0,
    endMin: tailEnd,
    part: 'cont',
  });
  return segments;
}

export interface ProjectedHotel {
  hotel: DayHotel;
  displayDate: string;
  displayTime: string;
  subTag: string;
}

export function projectHotel(
  hotel: DayHotel,
  displayTz: string,
  policy: HotelTzPolicy
): ProjectedHotel {
  const refMs = hotel.instantUtc ?? zonedLocalToUtcMs(hotel.localDate, 720, hotel.localTimezone);
  const homeShort = getTimezoneShortName(hotel.localTimezone, refMs);
  const dispShort = getTimezoneShortName(displayTz, refMs);
  const differs = hotel.localTimezone !== displayTz;

  if (policy === 'follow-tz' && hotel.instantUtc !== null) {
    const p = utcMsToZonedParts(hotel.instantUtc, displayTz);
    const dayChanged = p.dateStr !== hotel.localDate;
    return {
      hotel,
      displayDate: p.dateStr,
      displayTime: `${formatMinutes(p.minutes)} ${dispShort}`,
      subTag: differs
        ? `${hotel.localTime} ${homeShort}${dayChanged ? ` · ${formatNiceDate(hotel.localDate)}` : ''}`
        : '',
    };
  }

  return {
    hotel,
    displayDate: hotel.localDate,
    displayTime: hotel.localTime ? `${hotel.localTime} ${homeShort}` : 'flexible',
    subTag: differs
      ? hotel.localTime
        ? `Pinned to ${homeShort}`
        : `Local date (${homeShort})`
      : '',
  };
}

export function resolveTransitionEndpoints(
  project: Project,
  blocks: TripBlock[],
  hotels: DayHotel[],
  trBlock: TripBlock
): { from: ResolvedEndpoint; to: ResolvedEndpoint } {
  const activities = blocks
    .filter((b) => b.kind === 'activity')
    .sort((a, b) => a.startUtc - b.startUtc);

  let prevAct: TripBlock | null = null;
  for (const act of activities) {
    if (act.endUtc <= trBlock.startUtc || act.startUtc < trBlock.startUtc) {
      prevAct = act;
    }
  }
  let nextAct: TripBlock | null = null;
  for (const act of activities) {
    if (act.startUtc >= trBlock.endUtc || (act.startUtc > trBlock.startUtc && act !== prevAct)) {
      nextAct = act;
      break;
    }
  }

  const trHomeDate = utcMsToZonedParts(trBlock.startUtc, project.homeTimezone).dateStr;
  const startHotel = hotels.find((h) => h.slot === 'start' && h.localDate === trHomeDate);
  const endHotel = hotels.find((h) => h.slot === 'end' && h.localDate === trHomeDate);

  const from: ResolvedEndpoint = prevAct
    ? {
        label: prevAct.topic,
        location: prevAct.location || prevAct.topic,
        address: prevAct.address,
        lat: prevAct.lat,
        lng: prevAct.lng,
        source: 'Previous Block',
        blockId: prevAct.id,
      }
    : startHotel
      ? {
          label: startHotel.name,
          location: startHotel.location || startHotel.name,
          address: startHotel.address,
          lat: startHotel.lat,
          lng: startHotel.lng,
          source: 'Day Start Hotel',
          hotelId: startHotel.id,
        }
      : {
          label: 'Unassigned Start',
          location: '',
          address: '',
          lat: null,
          lng: null,
          source: 'None',
        };

  const to: ResolvedEndpoint = nextAct
    ? {
        label: nextAct.topic,
        location: nextAct.location || nextAct.topic,
        address: nextAct.address,
        lat: nextAct.lat,
        lng: nextAct.lng,
        source: 'Next Block',
        blockId: nextAct.id,
      }
    : endHotel
      ? {
          label: endHotel.name,
          location: endHotel.location || endHotel.name,
          address: endHotel.address,
          lat: endHotel.lat,
          lng: endHotel.lng,
          source: 'Day End Hotel',
          hotelId: endHotel.id,
        }
      : {
          label: 'Unassigned Destination',
          location: '',
          address: '',
          lat: null,
          lng: null,
          source: 'None',
        };

  return { from, to };
}

export function buildGoogleMapsDirectionsUrl(params: {
  origin: string;
  destination: string;
  waypoints?: string[];
  mode?: TravelMode;
}): string {
  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  url.searchParams.set('origin', params.origin);
  url.searchParams.set('destination', params.destination);
  if (params.waypoints && params.waypoints.length > 0) {
    url.searchParams.set('waypoints', params.waypoints.join('|'));
  }
  url.searchParams.set('travelmode', params.mode || 'transit');
  return url.toString();
}

export function buildGoogleMapsPlaceUrl(query: string): string {
  const url = new URL('https://www.google.com/maps/search/');
  url.searchParams.set('api', '1');
  url.searchParams.set('query', query);
  return url.toString();
}
