import type {
  BlockCategory,
  BlockKind,
  BlockPlace,
  TravelMode,
  TripBlock,
  VersionActor,
} from '../../shared/types.js';
import { normalizePlaces } from '../../shared/places.js';
import { validateCoord } from './common.js';

/** The user-editable fields of a block (everything except identity and timestamps). */
export interface BlockFields {
  kind: BlockKind;
  startUtc: number;
  endUtc: number;
  topic: string;
  location: string;
  address: string;
  lat: number | null;
  lng: number | null;
  category: BlockCategory;
  travelMode: TravelMode;
  durationText: string;
  costEstimate: string;
  notes: string;
  places: BlockPlace[];
  updatedBy: VersionActor;
}

export interface NewBlockInput {
  kind?: BlockKind;
  startUtc: number;
  endUtc: number;
  topic: string;
  location?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
  category?: BlockCategory;
  travelMode?: TravelMode;
  durationText?: string;
  costEstimate?: string;
  notes?: string;
  places?: BlockPlace[];
  updatedBy?: VersionActor;
}

export interface BlockPatch {
  kind?: BlockKind;
  startUtc?: number;
  endUtc?: number;
  topic?: string;
  location?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
  category?: BlockCategory;
  travelMode?: TravelMode;
  durationText?: string;
  costEstimate?: string;
  notes?: string;
  appendNotes?: string;
  /** Replace the whole ordered places list. */
  places?: BlockPlace[];
  /** Append to the existing places list. */
  addPlaces?: BlockPlace[];
  updatedBy?: VersionActor;
}

const MIN_BLOCK_MS = 15 * 60000;

function requireEpoch(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new Error(`${name} must be a finite epoch millisecond timestamp.`);
  }
  return v;
}

export function buildNewBlock(input: NewBlockInput): BlockFields {
  requireEpoch(input.startUtc, 'startUtc');
  requireEpoch(input.endUtc, 'endUtc');
  const lat = validateCoord(input.lat, -90, 90, 'lat');
  const lng = validateCoord(input.lng, -180, 180, 'lng');
  const startUtc = Math.round(input.startUtc);
  const endUtc = Math.max(startUtc + MIN_BLOCK_MS, Math.round(input.endUtc));
  const kind: BlockKind = input.kind === 'transition' ? 'transition' : 'activity';
  return {
    kind,
    startUtc,
    endUtc,
    topic: input.topic?.trim() || (kind === 'transition' ? 'Transition' : 'Untitled Block'),
    location: input.location?.trim() ?? '',
    address: input.address?.trim() ?? '',
    lat,
    lng,
    category: input.category ?? 'activity',
    travelMode: input.travelMode ?? 'transit',
    durationText: input.durationText?.trim() ?? '',
    costEstimate: input.costEstimate?.trim() ?? '',
    notes: input.notes ?? '',
    places: kind === 'activity' ? normalizePlaces(input.places) : [],
    updatedBy: input.updatedBy ?? 'user',
  };
}

export function applyBlockPatch(current: TripBlock, patch: BlockPatch): BlockFields {
  if (patch.startUtc !== undefined) requireEpoch(patch.startUtc, 'startUtc');
  if (patch.endUtc !== undefined) requireEpoch(patch.endUtc, 'endUtc');

  const lat = patch.lat !== undefined ? validateCoord(patch.lat, -90, 90, 'lat') : current.lat;
  const lng = patch.lng !== undefined ? validateCoord(patch.lng, -180, 180, 'lng') : current.lng;
  const startUtc = patch.startUtc !== undefined ? Math.round(patch.startUtc) : current.startUtc;
  const rawEnd = patch.endUtc !== undefined ? Math.round(patch.endUtc) : current.endUtc;
  const endUtc = Math.max(startUtc + MIN_BLOCK_MS, rawEnd);

  let notes = patch.notes !== undefined ? patch.notes : current.notes;
  if (patch.appendNotes && patch.appendNotes.trim()) {
    notes = notes.trim()
      ? `${notes.trim()}\n\n${patch.appendNotes.trim()}`
      : patch.appendNotes.trim();
  }

  let places = current.places;
  if (patch.places !== undefined) {
    if (!Array.isArray(patch.places)) throw new Error('places must be an array.');
    places = normalizePlaces(patch.places);
  }
  if (patch.addPlaces !== undefined) {
    if (!Array.isArray(patch.addPlaces)) throw new Error('addPlaces must be an array.');
    places = normalizePlaces([...places, ...patch.addPlaces]);
  }
  const kind = patch.kind ?? current.kind;
  if (kind !== 'activity') places = [];

  return {
    kind,
    startUtc,
    endUtc,
    topic: patch.topic !== undefined ? patch.topic.trim() || current.topic : current.topic,
    location: patch.location !== undefined ? patch.location.trim() : current.location,
    address: patch.address !== undefined ? patch.address.trim() : current.address,
    lat,
    lng,
    category: patch.category ?? current.category,
    travelMode: patch.travelMode ?? current.travelMode,
    durationText:
      patch.durationText !== undefined ? patch.durationText.trim() : current.durationText,
    costEstimate:
      patch.costEstimate !== undefined ? patch.costEstimate.trim() : current.costEstimate,
    notes,
    places,
    updatedBy: patch.updatedBy ?? current.updatedBy,
  };
}
