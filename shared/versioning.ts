import type {
  DayHotel,
  FieldChange,
  ProjectVersionSnapshot,
  TripBlock,
  VersionBlockDiff,
  VersionDiff,
  VersionHotelDiff,
} from './types.js';
import { formatMinutes, utcMsToZonedParts } from './timezone.js';

/** JSON with sorted keys: JSONB does not preserve key order, so plain stringify gives false differences. */
function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x
  );
}

function truncate(val: string, max = 90): string {
  const clean = val.replace(/\s+/g, ' ').trim();
  // count code points so a cut never lands inside an emoji (a lone surrogate is not valid text)
  const chars = Array.from(clean);
  if (chars.length <= max) return clean;
  return `${chars.slice(0, max - 1).join('')}…`;
}

function fmtBlockRange(block: TripBlock, tz: string): string {
  const s = utcMsToZonedParts(block.startUtc, tz);
  const e = utcMsToZonedParts(block.endUtc, tz);
  if (s.dateStr !== e.dateStr) {
    return `${s.dateStr} ${formatMinutes(s.minutes)}–${e.dateStr} ${formatMinutes(e.minutes)}`;
  }
  return `${s.dateStr} ${formatMinutes(s.minutes)}–${formatMinutes(e.minutes)}`;
}

function fmtCoords(lat: number | null, lng: number | null): string {
  if (lat === null || lng === null) return '(none)';
  return `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
}

function diffBlockFields(prev: TripBlock, next: TripBlock, tz: string): FieldChange[] {
  const changes: FieldChange[] = [];
  if (prev.kind !== next.kind) {
    changes.push({ field: 'kind', before: prev.kind, after: next.kind });
  }
  if (prev.topic !== next.topic) {
    changes.push({ field: 'topic', before: prev.topic, after: next.topic });
  }
  if (prev.startUtc !== next.startUtc || prev.endUtc !== next.endUtc) {
    changes.push({
      field: 'time',
      before: fmtBlockRange(prev, tz),
      after: fmtBlockRange(next, tz),
    });
  }
  if (prev.location !== next.location) {
    changes.push({
      field: 'location',
      before: prev.location || '(none)',
      after: next.location || '(none)',
    });
  }
  if (prev.address !== next.address) {
    changes.push({
      field: 'address',
      before: truncate(prev.address || '(none)', 60),
      after: truncate(next.address || '(none)', 60),
    });
  }
  if (prev.lat !== next.lat || prev.lng !== next.lng) {
    changes.push({
      field: 'coordinates',
      before: fmtCoords(prev.lat, prev.lng),
      after: fmtCoords(next.lat, next.lng),
    });
  }
  if (prev.category !== next.category && next.kind === 'activity') {
    changes.push({ field: 'category', before: prev.category, after: next.category });
  }
  if (prev.travelMode !== next.travelMode && next.kind === 'transition') {
    changes.push({ field: 'mode', before: prev.travelMode, after: next.travelMode });
  }
  if (prev.durationText !== next.durationText) {
    changes.push({
      field: 'duration',
      before: prev.durationText || '(auto)',
      after: next.durationText || '(auto)',
    });
  }
  if (prev.costEstimate !== next.costEstimate) {
    changes.push({
      field: 'cost',
      before: prev.costEstimate || '(none)',
      after: next.costEstimate || '(none)',
    });
  }
  if (stableJson(prev.places ?? []) !== stableJson(next.places ?? [])) {
    const p = prev.places ?? [];
    const n = next.places ?? [];
    const names = (l: typeof p) => l.map((x) => x.title || '(untitled)').join(', ') || '(none)';
    changes.push({
      field: 'places',
      before: truncate(`${p.length}: ${names(p)}`),
      after: truncate(`${n.length}: ${names(n)}`),
    });
  }
  if (prev.notes !== next.notes) {
    changes.push({
      field: 'notes',
      before: truncate(prev.notes || '(empty)'),
      after: truncate(next.notes || '(empty)'),
    });
  }
  return changes;
}

function diffHotelFields(prev: DayHotel, next: DayHotel): FieldChange[] {
  const changes: FieldChange[] = [];
  if (prev.name !== next.name) {
    changes.push({ field: 'name', before: prev.name, after: next.name });
  }
  if (prev.location !== next.location) {
    changes.push({
      field: 'location',
      before: prev.location || '(none)',
      after: next.location || '(none)',
    });
  }
  if (prev.address !== next.address) {
    changes.push({
      field: 'address',
      before: truncate(prev.address || '(none)', 60),
      after: truncate(next.address || '(none)', 60),
    });
  }
  if (prev.lat !== next.lat || prev.lng !== next.lng) {
    changes.push({
      field: 'coordinates',
      before: fmtCoords(prev.lat, prev.lng),
      after: fmtCoords(next.lat, next.lng),
    });
  }
  if (prev.localTime !== next.localTime || prev.localTimezone !== next.localTimezone) {
    changes.push({
      field: 'time',
      before: prev.localTime ? `${prev.localTime} (${prev.localTimezone})` : 'flexible',
      after: next.localTime ? `${next.localTime} (${next.localTimezone})` : 'flexible',
    });
  }
  if (prev.notes !== next.notes) {
    changes.push({
      field: 'notes',
      before: truncate(prev.notes || '(empty)'),
      after: truncate(next.notes || '(empty)'),
    });
  }
  return changes;
}

export function computeVersionDiff(
  prev: ProjectVersionSnapshot | null,
  next: ProjectVersionSnapshot
): VersionDiff {
  const tz = next.project.homeTimezone || 'Asia/Tokyo';
  const projectChanges: FieldChange[] = [];
  const blockDiffs: VersionBlockDiff[] = [];
  const hotelDiffs: VersionHotelDiff[] = [];

  if (prev) {
    if (prev.project.name !== next.project.name) {
      projectChanges.push({
        field: 'name',
        before: prev.project.name,
        after: next.project.name,
      });
    }
    if (prev.project.description !== next.project.description) {
      projectChanges.push({
        field: 'description',
        before: truncate(prev.project.description || '(empty)'),
        after: truncate(next.project.description || '(empty)'),
      });
    }
    if (prev.project.homeTimezone !== next.project.homeTimezone) {
      projectChanges.push({
        field: 'homeTimezone',
        before: prev.project.homeTimezone,
        after: next.project.homeTimezone,
      });
    }
    if (prev.project.dates.join(',') !== next.project.dates.join(',')) {
      const fmtDates = (ds: string[]) =>
        ds.length === 0
          ? '0 days'
          : ds.length === 1
            ? `1 day (${ds[0]})`
            : `${ds.length} days (${ds[0]}..${ds[ds.length - 1]})`;
      projectChanges.push({
        field: 'dates',
        before: fmtDates(prev.project.dates),
        after: fmtDates(next.project.dates),
      });
    }
  }

  const prevBlocks = new Map<string, TripBlock>((prev?.blocks ?? []).map((b) => [b.id, b]));
  const nextBlocks = new Map<string, TripBlock>(next.blocks.map((b) => [b.id, b]));

  for (const b of next.blocks) {
    const old = prevBlocks.get(b.id);
    if (!old) {
      blockDiffs.push({
        id: b.id,
        kind: b.kind,
        topic: b.topic,
        status: 'added',
        afterBlock: b,
      });
    } else {
      const changes = diffBlockFields(old, b, tz);
      if (changes.length > 0) {
        blockDiffs.push({
          id: b.id,
          kind: b.kind,
          topic: b.topic,
          status: 'modified',
          changes,
          beforeBlock: old,
          afterBlock: b,
        });
      }
    }
  }

  for (const old of prev?.blocks ?? []) {
    if (!nextBlocks.has(old.id)) {
      blockDiffs.push({
        id: old.id,
        kind: old.kind,
        topic: old.topic,
        status: 'removed',
        beforeBlock: old,
      });
    }
  }

  const prevHotels = new Map<string, DayHotel>((prev?.hotels ?? []).map((h) => [h.id, h]));
  const nextHotels = new Map<string, DayHotel>(next.hotels.map((h) => [h.id, h]));

  for (const h of next.hotels) {
    const old = prevHotels.get(h.id);
    if (!old) {
      hotelDiffs.push({
        id: h.id,
        slot: h.slot,
        localDate: h.localDate,
        name: h.name,
        status: 'added',
        afterHotel: h,
      });
    } else {
      const changes = diffHotelFields(old, h);
      if (changes.length > 0) {
        hotelDiffs.push({
          id: h.id,
          slot: h.slot,
          localDate: h.localDate,
          name: h.name,
          status: 'modified',
          changes,
          beforeHotel: old,
          afterHotel: h,
        });
      }
    }
  }

  for (const old of prev?.hotels ?? []) {
    if (!nextHotels.has(old.id)) {
      hotelDiffs.push({
        id: old.id,
        slot: old.slot,
        localDate: old.localDate,
        name: old.name,
        status: 'removed',
        beforeHotel: old,
      });
    }
  }

  const addedCount =
    blockDiffs.filter((d) => d.status === 'added').length +
    hotelDiffs.filter((d) => d.status === 'added').length;
  const modifiedCount =
    blockDiffs.filter((d) => d.status === 'modified').length +
    hotelDiffs.filter((d) => d.status === 'modified').length +
    projectChanges.length;
  const removedCount =
    blockDiffs.filter((d) => d.status === 'removed').length +
    hotelDiffs.filter((d) => d.status === 'removed').length;

  return {
    addedCount,
    modifiedCount,
    removedCount,
    projectChanges,
    blocks: blockDiffs,
    hotels: hotelDiffs,
  };
}

export function summarizeVersionDiff(action: string, diff: VersionDiff): string {
  const parts: string[] = [];
  const addedBlocks = diff.blocks.filter((b) => b.status === 'added');
  const modBlocks = diff.blocks.filter((b) => b.status === 'modified');
  const remBlocks = diff.blocks.filter((b) => b.status === 'removed');
  const addedHotels = diff.hotels.filter((h) => h.status === 'added');
  const modHotels = diff.hotels.filter((h) => h.status === 'modified');
  const remHotels = diff.hotels.filter((h) => h.status === 'removed');

  if (addedBlocks.length === 1 && modBlocks.length === 0 && remBlocks.length === 0 && diff.hotels.length === 0) {
    return `Added ${addedBlocks[0].kind === 'transition' ? 'transition' : 'block'} "${addedBlocks[0].topic}"`;
  }
  if (modBlocks.length === 1 && addedBlocks.length === 0 && remBlocks.length === 0 && diff.hotels.length === 0) {
    const fields = modBlocks[0].changes?.map((c) => c.field).join(', ') || 'details';
    const verb =
      action === 'resize_block' ? 'Resized' : action === 'move_block' ? 'Moved' : 'Updated';
    return `${verb} "${modBlocks[0].topic}" (${fields})`;
  }
  if (remBlocks.length === 1 && addedBlocks.length === 0 && modBlocks.length === 0 && diff.hotels.length === 0) {
    return `Removed "${remBlocks[0].topic}"`;
  }
  if (addedHotels.length === 1 && diff.blocks.length === 0 && modHotels.length === 0 && remHotels.length === 0) {
    return `Set ${addedHotels[0].slot} hotel "${addedHotels[0].name}" (${addedHotels[0].localDate})`;
  }
  if (modHotels.length === 1 && diff.blocks.length === 0 && addedHotels.length === 0 && remHotels.length === 0) {
    return `Updated ${modHotels[0].slot} hotel "${modHotels[0].name}"`;
  }
  if (remHotels.length === 1 && diff.blocks.length === 0 && addedHotels.length === 0 && modHotels.length === 0) {
    return `Removed ${remHotels[0].slot} hotel "${remHotels[0].name}"`;
  }

  if (addedBlocks.length) parts.push(`+${addedBlocks.length} blocks`);
  if (modBlocks.length) parts.push(`~${modBlocks.length} blocks`);
  if (remBlocks.length) parts.push(`-${remBlocks.length} blocks`);
  if (addedHotels.length) parts.push(`+${addedHotels.length} hotels`);
  if (modHotels.length) parts.push(`~${modHotels.length} hotels`);
  if (remHotels.length) parts.push(`-${remHotels.length} hotels`);
  if (diff.projectChanges.length) {
    parts.push(`updated ${diff.projectChanges.map((c) => c.field).join(', ')}`);
  }

  return parts.length > 0 ? parts.join(', ') : action.replace(/_/g, ' ');
}
