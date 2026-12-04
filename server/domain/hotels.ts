import type { HotelSlot } from '../../shared/types.js';
import {
  assertIsoDate,
  normalizeTimezone,
  parseTimeToMinutes,
  zonedLocalToUtcMs,
} from '../../shared/timezone.js';
import { validateCoord } from './common.js';

export interface HotelInput {
  slot: HotelSlot;
  localDate: string;
  localTimezone?: string;
  localTime?: string;
  name: string;
  location?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
  notes?: string;
}

export interface HotelFields {
  slot: HotelSlot;
  localDate: string;
  localTimezone: string;
  localTime: string;
  instantUtc: number | null;
  name: string;
  location: string;
  address: string;
  lat: number | null;
  lng: number | null;
  notes: string;
}

export function buildHotel(input: HotelInput, homeTimezone: string): HotelFields {
  assertIsoDate(input.localDate);
  const name = String(input.name ?? '').trim();
  if (!name) throw new Error('Hotel name is required.');

  const lat = validateCoord(input.lat, -90, 90, 'lat');
  const lng = validateCoord(input.lng, -180, 180, 'lng');
  const slot: HotelSlot = input.slot === 'end' ? 'end' : 'start';
  const localTimezone = normalizeTimezone(input.localTimezone, homeTimezone);
  const localTime = (input.localTime ?? '').trim();
  const instantUtc = localTime
    ? zonedLocalToUtcMs(input.localDate, parseTimeToMinutes(localTime), localTimezone)
    : null;
  return {
    slot,
    localDate: input.localDate,
    localTimezone,
    localTime,
    instantUtc,
    name,
    location: input.location?.trim() || name,
    address: input.address?.trim() ?? '',
    lat,
    lng,
    notes: input.notes ?? '',
  };
}
