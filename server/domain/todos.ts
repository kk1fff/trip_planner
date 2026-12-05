import type { TodoPlacement } from '../../shared/todoKeys.js';
import type { Todo, VersionActor } from '../../shared/types.js';

export type { TodoPlacement };

/** Pure todo rules: validation, patching and fractional ordering keys. No IO. */

export const MAX_TODO_TITLE = 200;
export const MAX_TODOS_PER_PROJECT = 1000;

export interface TodoFields {
  blockId: string | null;
  title: string;
  done: boolean;
  sortKey: string;
  createdBy: VersionActor;
  doneBy: VersionActor | null;
  doneAt: string | null;
}

export interface NewTodoInput extends TodoPlacement {
  title: string;
  blockId?: string | null;
}

export interface TodoPatch {
  title?: string;
  done?: boolean;
  /** Re-link to a block, or null to make it project-wide. */
  blockId?: string | null;
  move?: TodoPlacement;
}

export function cleanTitle(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('title must be a string.');
  const t = raw.replace(/\s+/g, ' ').trim();
  if (!t) throw new Error('title is required.');
  if (Array.from(t).length > MAX_TODO_TITLE) throw new Error(`title must be at most ${MAX_TODO_TITLE} characters.`);
  return t;
}

export function cleanId(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(raw)) throw new Error('Not a valid id.');
  return raw;
}

export function validatePlacement(p: TodoPlacement | undefined): TodoPlacement {
  if (p === undefined || p === null) return {};
  if (typeof p !== 'object') throw new Error('placement must be an object.');
  const out: TodoPlacement = {};
  if (p.afterId !== undefined) out.afterId = cleanId(p.afterId) ?? undefined;
  if (p.beforeId !== undefined) out.beforeId = cleanId(p.beforeId) ?? undefined;
  if (p.to !== undefined) {
    if (p.to !== 'start' && p.to !== 'end') throw new Error('to must be "start" or "end".');
    out.to = p.to;
  }
  const given = [out.afterId, out.beforeId, out.to].filter((x) => x !== undefined).length;
  if (given > 1 && !(out.afterId && out.beforeId && !out.to)) {
    throw new Error('Give one of afterId, beforeId or to (or afterId together with beforeId).');
  }
  return out;
}

export function buildNewTodo(input: NewTodoInput, actor: VersionActor, sortKey: string): TodoFields {
  return {
    blockId: cleanId(input.blockId),
    title: cleanTitle(input.title),
    done: false,
    sortKey,
    createdBy: actor,
    doneBy: null,
    doneAt: null,
  };
}

/** Applies title/done/blockId (not `move`; ordering needs the neighbours, so the store does it). */
export function applyTodoPatch(current: Todo, patch: TodoPatch, actor: VersionActor, now: string): TodoFields {
  const done = patch.done === undefined ? current.done : Boolean(patch.done);
  const doneChanged = done !== current.done;
  return {
    blockId: patch.blockId === undefined ? current.blockId : cleanId(patch.blockId),
    title: patch.title === undefined ? current.title : cleanTitle(patch.title),
    done,
    sortKey: current.sortKey,
    createdBy: current.createdBy,
    doneBy: doneChanged ? (done ? actor : null) : current.doneBy,
    doneAt: doneChanged ? (done ? now : null) : current.doneAt,
  };
}

export { keyBetween } from '../../shared/todoKeys.js';
