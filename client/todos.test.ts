import test from 'node:test';
import assert from 'node:assert/strict';
import { keyBetween } from '../shared/todoKeys.js';
import type { Todo, TripBlock } from '../shared/types.js';
import {
  blockOf,
  filterTodos,
  groupTodos,
  moveTodoLocal,
  placementForDrop,
  setDoneLocal,
  sortTodos,
  todoCountsByBlock,
} from './todos.js';

const todo = (id: string, key: string, over: Partial<Todo> = {}): Todo => ({
  id,
  projectId: 'p',
  blockId: null,
  title: id,
  done: false,
  sortKey: key,
  version: 1,
  createdBy: 'user',
  doneBy: null,
  doneAt: null,
  createdAt: '',
  updatedAt: '',
  ...over,
});
const block = (id: string, startUtc: number, topic = id): TripBlock =>
  ({ id, projectId: 'p', kind: 'activity', startUtc, endUtc: startUtc + 3600_000, topic, category: 'sightseeing' }) as TripBlock;

test('todos: sorted by (key, id), filtered by status', () => {
  const ts = [todo('c', 'b'), todo('a', 'b'), todo('z', 'V'), todo('d', 'a', { done: true })];
  assert.deepEqual(sortTodos(ts).map((t) => t.id), ['z', 'd', 'a', 'c'], 'key first, then id for equal keys');
  assert.deepEqual(filterTodos(ts, 'open').map((t) => t.id), ['c', 'a', 'z']);
  assert.deepEqual(filterTodos(ts, 'done').map((t) => t.id), ['d']);
  assert.equal(filterTodos(ts, 'all').length, 4);
});

test('todos: counts and links ignore todos whose block no longer exists', () => {
  const blocks = [block('b1', 0), block('b2', 1)];
  const ts = [todo('1', 'a', { blockId: 'b1' }), todo('2', 'b', { blockId: 'b1', done: true }), todo('3', 'c', { blockId: 'gone' }), todo('4', 'd')];
  const counts = todoCountsByBlock(ts, blocks);
  assert.deepEqual(counts.get('b1'), { open: 1, total: 2 });
  assert.equal(counts.get('b2'), undefined);
  assert.equal(counts.has('gone'), false);
  assert.equal(blockOf(ts[2], blocks), undefined, 'an unknown block reads as project-wide');
  assert.equal(blockOf(ts[0], blocks)?.id, 'b1');
});

test('todos: grouping by block, by day, or not at all', () => {
  const day1 = Date.UTC(2026, 3, 1, 1, 0);
  const day2 = Date.UTC(2026, 3, 2, 1, 0);
  const blocks = [block('b1', day1, 'Senso-ji'), block('b2', day2, 'Nara'), block('b3', day1 + 3600_000, 'Lunch')];
  const ts = [
    todo('1', 'a'),
    todo('2', 'b', { blockId: 'b2' }),
    todo('3', 'c', { blockId: 'b1' }),
    todo('4', 'd', { blockId: 'gone' }),
    todo('5', 'e', { blockId: 'b3' }),
  ];
  const byBlock = groupTodos(ts, blocks, 'block', 'Asia/Tokyo');
  assert.deepEqual(byBlock.map((g) => [g.label, g.todos.map((t) => t.id)]), [
    ['Project-wide', ['1', '4']],
    ['Senso-ji', ['3']],
    ['Nara', ['2']],
    ['Lunch', ['5']],
  ]);
  const byDay = groupTodos(ts, blocks, 'day', 'Asia/Tokyo');
  assert.deepEqual(byDay.map((g) => [g.label, g.todos.map((t) => t.id)]), [
    ['Project-wide', ['1', '4']],
    ['2026-04-01', ['3', '5']],
    ['2026-04-02', ['2']],
  ]);
  assert.deepEqual(groupTodos(ts, blocks, 'none', 'Asia/Tokyo').map((g) => g.todos.length), [5]);
  assert.deepEqual(groupTodos([], blocks, 'none', 'Asia/Tokyo'), []);
  assert.deepEqual(groupTodos([], blocks, 'block', 'Asia/Tokyo'), [], 'empty groups are dropped');
});

test('todos: a local move picks the same key the server will and keeps the order', () => {
  const k1 = keyBetween(null, null);
  const k2 = keyBetween(k1, null);
  const k3 = keyBetween(k2, null);
  const ts = [todo('a', k1), todo('b', k2), todo('c', k3)];
  const moved = moveTodoLocal(ts, 'c', { beforeId: 'a' })!;
  assert.deepEqual(moved.map((t) => t.id), ['c', 'a', 'b']);
  assert.equal(moved[0].sortKey, keyBetween(null, k1));
  assert.equal(moved[0].version, 1, 'the version only changes when the server answers');
  assert.deepEqual(moveTodoLocal(ts, 'a', { afterId: 'b' })!.map((t) => t.id), ['b', 'a', 'c']);
  assert.deepEqual(moveTodoLocal(ts, 'a', { to: 'end' })!.map((t) => t.id), ['b', 'c', 'a']);
  assert.equal(moveTodoLocal(ts, 'a', { afterId: 'nope' }), null, 'an unknown anchor is refused');
});

test('todos: optimistic check-off records who and when, and revert clears it', () => {
  const t = todo('a', 'V');
  const done = setDoneLocal(t, true, 'user', '2026-01-01T00:00:00.000Z');
  assert.equal(done.done, true);
  assert.equal(done.doneBy, 'user');
  assert.equal(done.doneAt, '2026-01-01T00:00:00.000Z');
  const back = setDoneLocal(done, false, 'user');
  assert.equal(back.done, false);
  assert.equal(back.doneBy, null);
  assert.equal(back.doneAt, null);
  assert.equal(setDoneLocal(t, false, 'user'), t, 'no change when already in that state');
});

test('todos: dropping on a row yields the placement, or null when nothing would change', () => {
  const ids = ['a', 'b', 'c', 'd'];
  assert.deepEqual(placementForDrop(ids, 'a', 'c', true), { afterId: 'c' });
  assert.deepEqual(placementForDrop(ids, 'd', 'b', false), { beforeId: 'b' });
  assert.equal(placementForDrop(ids, 'b', 'b', true), null, 'onto itself');
  assert.equal(placementForDrop(ids, 'b', 'a', true), null, 'already right after a');
  assert.equal(placementForDrop(ids, 'a', 'b', false), null, 'already right before b');
  assert.equal(placementForDrop(ids, 'x', 'b', false), null, 'unknown id');
});
