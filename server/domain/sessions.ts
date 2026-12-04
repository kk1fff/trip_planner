import type { HotelTzPolicy, SessionState } from '../../shared/types.js';
import { normalizeTimezone } from '../../shared/timezone.js';

export interface SessionPatch {
  displayTimezone?: string;
  hotelTzPolicy?: HotelTzPolicy;
  selectedNodes?: string[];
  activeBlockId?: string | null;
}

export interface SessionPatchContext {
  projectHomeTimezone: string;
  validBlockIds: Set<string>;
  validHotelIds: Set<string>;
  /** Project id of the block named by `patch.activeBlockId`, or null if it does not exist. */
  activeBlockProjectId: string | null;
}

export interface SessionFields {
  displayTimezone: string;
  displayTimezonePinned: boolean;
  hotelTzPolicy: HotelTzPolicy;
  selectedNodes: string[];
  activeBlockId: string | null;
}

/** Mirrors the user-facing rules for session state: pinning, selection pruning, focus. */
export function applySessionPatch(
  current: SessionState,
  patch: SessionPatch,
  ctx: SessionPatchContext
): SessionFields {
  let selectedNodes = current.selectedNodes;
  let activeBlockId = current.activeBlockId;
  let displayTimezone = current.displayTimezone;
  let pinned = current.displayTimezonePinned;
  let hotelTzPolicy = current.hotelTzPolicy;

  if (patch.displayTimezone !== undefined) {
    const requested = normalizeTimezone(patch.displayTimezone, current.displayTimezone);
    // Choosing the project's own zone just means "follow the project" again.
    pinned = requested !== ctx.projectHomeTimezone;
    displayTimezone = requested;
  }
  if (patch.hotelTzPolicy !== undefined) {
    hotelTzPolicy = patch.hotelTzPolicy === 'pin-local' ? 'pin-local' : 'follow-tz';
  }
  if (patch.selectedNodes !== undefined) {
    const seen = new Set<string>();
    selectedNodes = [];
    for (const k of patch.selectedNodes) {
      const s = String(k).trim();
      if (s && !seen.has(s) && (ctx.validBlockIds.has(s) || ctx.validHotelIds.has(s))) {
        seen.add(s);
        selectedNodes.push(s);
      }
    }
  }
  if (patch.activeBlockId !== undefined) {
    if (patch.activeBlockId === null) {
      activeBlockId = null;
    } else {
      if (ctx.activeBlockProjectId !== current.projectId) {
        throw new Error(`Block "${patch.activeBlockId}" does not belong to this project.`);
      }
      activeBlockId = patch.activeBlockId;
    }
  }
  return { displayTimezone, displayTimezonePinned: pinned, hotelTzPolicy, selectedNodes, activeBlockId };
}
