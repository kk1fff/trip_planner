import type pg from 'pg';
import type { Todo, VersionActor } from '../../../shared/types.js';
import { PlacementError, placementKey } from '../../../shared/todoKeys.js';
import { genId, nowIso } from '../../domain/common.js';
import {
  MAX_TODOS_PER_PROJECT,
  applyTodoPatch,
  buildNewTodo,
  validatePlacement,
  type NewTodoInput,
  type TodoPatch,
  type TodoPlacement,
} from '../../domain/todos.js';
import { NotFoundError, TodoConflictError, ValidationError } from '../types.js';
import { toJson } from './json.js';
import type { Queryable } from './pool.js';
import { mapTodo, todoBag } from './rows.js';

/**
 * Todo persistence. Todos are NOT project content: no project version bump, no history row.
 * Each row is guarded by its own `version`: an update or delete states the version it is based
 * on and runs under a row lock, so two writers to the same todo can never both win.
 */

type Orderable = { id: string; key: string };

export async function listTodos(q: Queryable, projectId: string): Promise<Todo[]> {
  const { rows } = await q.query('SELECT * FROM todos WHERE project_id = $1 ORDER BY sort_key ASC, id COLLATE "C" ASC', [projectId]);
  return rows.map(mapTodo);
}

export async function getTodo(q: Queryable, id: string): Promise<Todo | null> {
  const { rows } = await q.query('SELECT * FROM todos WHERE id = $1', [id]);
  return rows[0] ? mapTodo(rows[0]) : null;
}

async function inTx<T>(pool: pg.Pool, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    try {
      const out = await fn(tx);
      await tx.query('COMMIT');
      return out;
    } catch (err) {
      await tx.query('ROLLBACK').catch(() => {});
      throw err;
    }
  } finally {
    tx.release();
  }
}

async function orderedKeys(q: Queryable, projectId: string, excludeId: string | null): Promise<Orderable[]> {
  const { rows } = await q.query(
    'SELECT id, sort_key FROM todos WHERE project_id = $1 AND ($2::text IS NULL OR id <> $2) ORDER BY sort_key ASC, id COLLATE "C" ASC',
    [projectId, excludeId]
  );
  return rows.map((r) => ({ id: String(r.id), key: String(r.sort_key) }));
}

/** The key for a todo placed as asked among `others` (all todos except the one being placed). */
function keyFor(others: Orderable[], placement: TodoPlacement): string {
  try {
    return placementKey(others, placement);
  } catch (err) {
    if (err instanceof PlacementError) {
      if (err.kind === 'not_found') throw new NotFoundError(err.message);
      throw new ValidationError('The todo list changed underneath this move; reload it and try again.');
    }
    throw err;
  }
}

async function requireBlocksInProject(tx: Queryable, projectId: string, blockIds: string[]): Promise<void> {
  const wanted = [...new Set(blockIds)];
  if (!wanted.length) return;
  const { rows } = await tx.query('SELECT id FROM blocks WHERE project_id = $1 AND id = ANY($2::text[])', [projectId, wanted]);
  const have = new Set(rows.map((r) => String(r.id)));
  const missing = wanted.find((id) => !have.has(id));
  if (missing) throw new ValidationError(`Block "${missing}" was not found in this project.`);
}

/** Inserts the todos in order (the first at `placement`, the rest right after each other). */
export async function createTodos(
  pool: pg.Pool,
  projectId: string,
  inputs: NewTodoInput[],
  actor: VersionActor
): Promise<Todo[]> {
  if (!inputs.length) return [];
  return inTx(pool, async (tx) => {
    const exists = await tx.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
    if (!exists.rows[0]) throw new NotFoundError('Project not found.');
    const { rows: cnt } = await tx.query('SELECT count(*)::int AS n FROM todos WHERE project_id = $1', [projectId]);
    if (Number(cnt[0].n) + inputs.length > MAX_TODOS_PER_PROJECT) {
      throw new ValidationError(`A project can hold at most ${MAX_TODOS_PER_PROJECT} todos.`);
    }
    await requireBlocksInProject(tx, projectId, inputs.flatMap((i) => (i.blockId ? [i.blockId] : [])));

    const ordered = await orderedKeys(tx, projectId, null);
    const created: Todo[] = [];
    let prevId: string | null = null;
    for (const input of inputs) {
      const placement = prevId ? { afterId: prevId } : validatePlacement(input);
      const key = keyFor(ordered, placement);
      const f = buildNewTodo(input, actor, key);
      const now = nowIso();
      const { rows } = await tx.query(
        `INSERT INTO todos (id, project_id, block_id, done, sort_key, version, created_at, updated_at, data)
         VALUES ($1, $2, $3, FALSE, $4, 1, $5, $5, $6::jsonb) RETURNING *`,
        [genId('todo'), projectId, f.blockId, key, now, toJson(todoBag(f))]
      );
      const todo = mapTodo(rows[0]);
      created.push(todo);
      ordered.push({ id: todo.id, key });
      ordered.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : 1));
      prevId = todo.id;
    }
    return created;
  });
}

async function lockTodo(tx: pg.PoolClient, todoId: string): Promise<Todo | null> {
  const { rows } = await tx.query('SELECT * FROM todos WHERE id = $1 FOR UPDATE', [todoId]);
  return rows[0] ? mapTodo(rows[0]) : null;
}

/** Null when the todo does not exist; throws TodoConflictError when `baseVersion` is stale. */
export async function updateTodo(
  pool: pg.Pool,
  todoId: string,
  baseVersion: number,
  patch: TodoPatch,
  actor: VersionActor
): Promise<Todo | null> {
  return inTx(pool, async (tx) => {
    const current = await lockTodo(tx, todoId);
    if (!current) return null;
    if (current.version !== baseVersion) throw new TodoConflictError(current);

    const now = nowIso();
    const f = applyTodoPatch(current, patch, actor, now);
    if (patch.blockId !== undefined && f.blockId) await requireBlocksInProject(tx, current.projectId, [f.blockId]);
    if (patch.move !== undefined) {
      // Serialise key computation with creates and other moves in this project.
      await tx.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [current.projectId]);
      const placement = validatePlacement(patch.move);
      if (placement.afterId === todoId || placement.beforeId === todoId) {
        throw new ValidationError('A todo cannot be placed relative to itself.');
      }
      f.sortKey = keyFor(await orderedKeys(tx, current.projectId, todoId), placement);
    }
    const { rows } = await tx.query(
      `UPDATE todos SET block_id = $2, done = $3, sort_key = $4, version = version + 1, updated_at = $5, data = $6::jsonb
        WHERE id = $1 RETURNING *`,
      [todoId, f.blockId, f.done, f.sortKey, now, toJson(todoBag(f))]
    );
    return mapTodo(rows[0]);
  });
}

/** Null when the todo does not exist; throws TodoConflictError when `baseVersion` is stale. */
export async function deleteTodo(pool: pg.Pool, todoId: string, baseVersion: number): Promise<Todo | null> {
  return inTx(pool, async (tx) => {
    const current = await lockTodo(tx, todoId);
    if (!current) return null;
    if (current.version !== baseVersion) throw new TodoConflictError(current);
    await tx.query('DELETE FROM todos WHERE id = $1', [todoId]);
    return current;
  });
}

/**
 * Copies a project's todos into another (branching). `blockMap` translates block ids; a todo whose
 * block has no counterpart becomes project-wide. Keys and order are kept; versions restart at 1.
 */
export async function copyTodos(
  tx: Queryable,
  fromProjectId: string,
  toProjectId: string,
  blockMap: Map<string, string>
): Promise<void> {
  const todos = await listTodos(tx, fromProjectId);
  const now = nowIso();
  for (const t of todos) {
    await tx.query(
      `INSERT INTO todos (id, project_id, block_id, done, sort_key, version, created_at, updated_at, data)
       VALUES ($1, $2, $3, $4, $5, 1, $6, $6, $7::jsonb)`,
      [
        genId('todo'),
        toProjectId,
        t.blockId ? (blockMap.get(t.blockId) ?? null) : null,
        t.done,
        t.sortKey,
        now,
        toJson(todoBag({ ...t, blockId: null })),
      ]
    );
  }
}
