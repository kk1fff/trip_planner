import { compareKeyed, placementKey, type TodoPlacement } from '../shared/todoKeys';
import { utcMsToZonedParts } from '../shared/timezone';
import type { Todo, TripBlock, VersionActor } from '../shared/types';

/** Pure todo helpers for the UI (no React, no IO), so they can be unit-tested. */

export type TodoFilter = 'open' | 'done' | 'all';
export type TodoGrouping = 'block' | 'day' | 'none';

export function sortTodos(todos: Todo[]): Todo[] {
  return [...todos].sort((a, b) => compareKeyed({ id: a.id, key: a.sortKey }, { id: b.id, key: b.sortKey }));
}

export function filterTodos(todos: Todo[], filter: TodoFilter): Todo[] {
  return filter === 'all' ? todos : todos.filter((t) => (filter === 'done') === t.done);
}

/** The block a todo points at, or undefined when it is project-wide or its block no longer exists. */
export function blockOf(todo: Todo, blocks: TripBlock[]): TripBlock | undefined {
  return todo.blockId ? blocks.find((b) => b.id === todo.blockId) : undefined;
}

/** Open / total todo counts per existing block (todos of a vanished block are not counted). */
export function todoCountsByBlock(todos: Todo[], blocks: TripBlock[]): Map<string, { open: number; total: number }> {
  const ids = new Set(blocks.map((b) => b.id));
  const out = new Map<string, { open: number; total: number }>();
  for (const t of todos) {
    if (!t.blockId || !ids.has(t.blockId)) continue;
    const c = out.get(t.blockId) ?? { open: 0, total: 0 };
    c.total += 1;
    if (!t.done) c.open += 1;
    out.set(t.blockId, c);
  }
  return out;
}

export interface TodoGroup {
  key: string;
  label: string;
  /** Present for a block group: the block's id (to link to it) and category. */
  block?: TripBlock;
  todos: Todo[];
}

/** Groups already-filtered todos for the project panel. Empty groups are dropped. */
export function groupTodos(todos: Todo[], blocks: TripBlock[], mode: TodoGrouping, displayTimezone: string): TodoGroup[] {
  if (mode === 'none') return todos.length ? [{ key: 'all', label: '', todos }] : [];
  const projectWide = todos.filter((t) => !blockOf(t, blocks));
  const groups: TodoGroup[] = [{ key: 'project', label: 'Project-wide', todos: projectWide }];
  if (mode === 'block') {
    for (const b of blocks) groups.push({ key: b.id, label: b.topic, block: b, todos: todos.filter((t) => t.blockId === b.id) });
  } else {
    const byDay = new Map<string, Todo[]>();
    for (const t of todos) {
      const b = blockOf(t, blocks);
      if (!b) continue;
      const day = utcMsToZonedParts(b.startUtc, displayTimezone).dateStr;
      byDay.set(day, [...(byDay.get(day) ?? []), t]);
    }
    for (const day of [...byDay.keys()].sort()) groups.push({ key: day, label: day, todos: byDay.get(day)! });
  }
  return groups.filter((g) => g.todos.length > 0);
}

/**
 * Applies a move locally, exactly as the server will: the todo gets a new key between its new
 * neighbours (the version is unchanged until the server answers). Null if the placement is invalid.
 */
export function moveTodoLocal(todos: Todo[], id: string, placement: TodoPlacement): Todo[] | null {
  const sorted = sortTodos(todos);
  const others = sorted.filter((t) => t.id !== id).map((t) => ({ id: t.id, key: t.sortKey }));
  try {
    const key = placementKey(others, placement);
    return sortTodos(sorted.map((t) => (t.id === id ? { ...t, sortKey: key } : t)));
  } catch {
    return null;
  }
}

/** Optimistic version of a check-off / revert. */
export function setDoneLocal(todo: Todo, done: boolean, actor: VersionActor, now = new Date().toISOString()): Todo {
  if (todo.done === done) return todo;
  return { ...todo, done, doneBy: done ? actor : null, doneAt: done ? now : null };
}

/**
 * Where dropping `draggedId` on `targetId` puts it. `after` is true when the pointer was in the
 * lower half of the target row. Null when it would not move (dropped onto itself or no-op).
 */
export function placementForDrop(visibleIds: string[], draggedId: string, targetId: string, after: boolean): TodoPlacement | null {
  if (draggedId === targetId) return null;
  const from = visibleIds.indexOf(draggedId);
  const to = visibleIds.indexOf(targetId);
  if (from < 0 || to < 0) return null;
  // already exactly there: right after the target, or right before it
  if (after && from === to + 1) return null;
  if (!after && from === to - 1) return null;
  return after ? { afterId: targetId } : { beforeId: targetId };
}
