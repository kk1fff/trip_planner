import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { keyBetween } from './domain/todos.js';
import { createTripPlannerMcpServer } from './mcp.js';
import { TodoConflictError } from './store/index.js';
import { openTestDb, startServer, UNCONDITIONAL } from './testutil.js';

const T0 = Date.UTC(2026, 3, 1, 1, 0);
const H = 3600_000;

test('Todo keys: keyBetween always yields a key strictly between its neighbours', () => {
  assert.equal(keyBetween(null, null), 'V');
  // repeated appends and prepends keep working and stay ordered
  let keys: string[] = [keyBetween(null, null)];
  for (let i = 0; i < 40; i++) keys.push(keyBetween(keys[keys.length - 1], null));
  for (let i = 0; i < 40; i++) keys.unshift(keyBetween(null, keys[0]));
  assert.deepEqual([...keys].sort(), keys, 'appends and prepends stay in order');
  assert.equal(new Set(keys).size, keys.length, 'all keys are distinct');
  // random insertions between neighbours (a deterministic LCG so a failure reproduces)
  let seed = 12345;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
  keys = [keyBetween(null, null)];
  for (let i = 0; i < 500; i++) {
    const at = rnd(keys.length + 1); // insert before keys[at]
    const k = keyBetween(at === 0 ? null : keys[at - 1], at === keys.length ? null : keys[at]);
    keys.splice(at, 0, k);
  }
  assert.deepEqual([...keys].sort(), keys, 'random insertions stay in order');
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.every((k) => !k.endsWith('0')), 'keys never end in the lowest digit, so there is always room');
  assert.throws(() => keyBetween('b', 'a'));
  assert.throws(() => keyBetween('a', 'a'));
});

test('Todo store: ordering, per-todo versions, blocks, branching, and no project versions', async () => {
  const db = await openTestDb();
  try {
    const p = await db.createProject({ name: 'Trip', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01'] });
    const other = await db.createProject({ name: 'Other', homeTimezone: 'Asia/Tokyo' });
    const b1 = await db.createBlock({ projectId: p.id, startUtc: T0, endUtc: T0 + H, topic: 'Senso-ji' });
    const bOther = await db.createBlock({ projectId: other.id, startUtc: T0, endUtc: T0 + H, topic: 'Elsewhere' });
    const s = db.store;
    const titles = async () => (await s.listTodos(p.id)).map((t) => t.title);
    const versionBefore = await db.currentVersion(p.id);

    // create appends in order; a batch keeps its order
    const [a] = await s.createTodos(p.id, [{ title: '  Buy   ICOCA  ' }], 'user');
    assert.equal(a.title, 'Buy ICOCA', 'whitespace is normalised');
    assert.equal(a.version, 1);
    assert.equal(a.blockId, null);
    assert.equal(a.createdBy, 'user');
    const [b, c, d] = await s.createTodos(p.id, [{ title: 'B', blockId: b1.id }, { title: 'C' }, { title: 'D' }], 'agent');
    assert.deepEqual(await titles(), ['Buy ICOCA', 'B', 'C', 'D']);
    assert.equal(b.createdBy, 'agent');
    assert.equal(b.blockId, b1.id);

    // placement on create
    const [first] = await s.createTodos(p.id, [{ title: 'first', to: 'start' }], 'user');
    const [mid] = await s.createTodos(p.id, [{ title: 'mid', afterId: b.id }], 'user');
    const [pre] = await s.createTodos(p.id, [{ title: 'pre', beforeId: c.id }], 'user');
    assert.deepEqual(await titles(), ['first', 'Buy ICOCA', 'B', 'mid', 'pre', 'C', 'D']);
    assert.equal(first.version, 1);
    void mid; void pre;

    // validation
    await assert.rejects(s.createTodos(p.id, [{ title: '   ' }], 'user'), /title is required/);
    await assert.rejects(s.createTodos(p.id, [{ title: 'x'.repeat(201) }], 'user'), /at most 200/);
    await assert.rejects(s.createTodos(p.id, [{ title: 'x', blockId: bOther.id }], 'user'), /not found in this project/, 'a block of another project is refused');
    await assert.rejects(s.createTodos(p.id, [{ title: 'x', blockId: 'nope' }], 'user'), /not found in this project/);
    await assert.rejects(s.createTodos(p.id, [{ title: 'x', afterId: 'todo_missing' }], 'user'), /not found/);
    await assert.rejects(s.createTodos(p.id, [{ title: 'x', afterId: a.id, to: 'start' }], 'user'), /one of afterId/);
    assert.equal((await s.listTodos(p.id)).length, 7, 'a failed batch inserts nothing');
    await assert.rejects(s.createTodos(p.id, [{ title: 'ok' }, { title: '' }], 'user'), /title is required/);
    assert.equal((await s.listTodos(p.id)).length, 7, 'a batch is all-or-nothing');

    // done: tracks who and when; every change bumps the version
    const done = await s.updateTodo(a.id, 1, { done: true }, 'agent');
    assert.equal(done!.done, true);
    assert.equal(done!.doneBy, 'agent');
    assert.ok(done!.doneAt);
    assert.equal(done!.version, 2);
    const reverted = await s.updateTodo(a.id, 2, { done: false }, 'user');
    assert.equal(reverted!.done, false);
    assert.equal(reverted!.doneBy, null);
    assert.equal(reverted!.doneAt, null);
    assert.equal(reverted!.version, 3);
    const same = await s.updateTodo(a.id, 3, { done: false }, 'user');
    assert.equal(same!.doneBy, null, 'setting done to its current value does not change who finished it');

    // optimistic concurrency: a stale base is refused and carries the current todo
    await assert.rejects(
      s.updateTodo(a.id, 1, { title: 'stale' }, 'user'),
      (err: unknown) => err instanceof TodoConflictError && err.current.version === 4 && err.current.title === 'Buy ICOCA'
    );
    assert.equal((await s.getTodo(a.id))!.title, 'Buy ICOCA', 'the stale write changed nothing');
    await assert.rejects(s.deleteTodo(a.id, 1), TodoConflictError);

    // two writers racing from the same version: exactly one wins
    const cur = (await s.getTodo(d.id))!;
    const race = await Promise.allSettled([
      s.updateTodo(d.id, cur.version, { title: 'from user' }, 'user'),
      s.updateTodo(d.id, cur.version, { title: 'from agent' }, 'agent'),
      s.updateTodo(d.id, cur.version, { done: true }, 'agent'),
    ]);
    assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1, 'only one of the concurrent writes is applied');
    assert.equal(race.filter((r) => r.status === 'rejected' && r.reason instanceof TodoConflictError).length, 2);
    assert.equal((await s.getTodo(d.id))!.version, cur.version + 1);

    // re-linking and un-linking; unknown / foreign blocks refused
    const t = (await s.getTodo(c.id))!;
    const linked = await s.updateTodo(c.id, t.version, { blockId: b1.id }, 'user');
    assert.equal(linked!.blockId, b1.id);
    await assert.rejects(s.updateTodo(c.id, linked!.version, { blockId: bOther.id }, 'user'), /not found in this project/);
    const unlinked = await s.updateTodo(c.id, linked!.version, { blockId: null }, 'user');
    assert.equal(unlinked!.blockId, null);

    // moving writes one row and keeps the rest untouched
    const all = await s.listTodos(p.id);
    const lastId = all[all.length - 1].id;
    const untouched = new Map(all.filter((x) => x.id !== lastId).map((x) => [x.id, x.version]));
    const moved = await s.updateTodo(lastId, all[all.length - 1].version, { move: { to: 'start' } }, 'user');
    assert.equal((await s.listTodos(p.id))[0].id, lastId);
    assert.equal(moved!.version, all[all.length - 1].version + 1);
    for (const x of (await s.listTodos(p.id)).filter((x) => x.id !== lastId)) assert.equal(x.version, untouched.get(x.id), 'other todos are not rewritten');
    const second = (await s.listTodos(p.id))[1];
    await s.updateTodo(lastId, moved!.version, { move: { afterId: second.id } }, 'user');
    assert.equal((await s.listTodos(p.id))[1].id, lastId, 'moved right after the second todo');
    const fresh = (await s.getTodo(lastId))!;
    await assert.rejects(s.updateTodo(lastId, fresh.version, { move: { afterId: lastId } }, 'user'), /relative to itself/);
    await assert.rejects(s.updateTodo(lastId, fresh.version, { move: { afterId: 'todo_missing' } }, 'user'), /not found/);

    // a missing todo is null, not an error
    assert.equal(await s.updateTodo('todo_missing', 1, { done: true }, 'user'), null);
    assert.equal(await s.deleteTodo('todo_missing', 1), null);

    // delete
    const gone = await s.deleteTodo(fresh.id, fresh.version);
    assert.equal(gone!.id, fresh.id);
    assert.equal((await s.getTodo(fresh.id)), null);

    // none of this was project content: no project version, no history rows
    assert.equal(await db.currentVersion(p.id), versionBefore, 'todos never bump the project version');

    // a deleted block leaves its todos alone (they re-attach if the block comes back)
    const [onB] = await s.createTodos(p.id, [{ title: 'on block', blockId: b1.id }], 'user');
    await db.deleteBlock(b1.id);
    assert.equal((await s.getTodo(onB.id))!.blockId, b1.id, 'the link survives block deletion (readers treat an unknown block as project-wide)');

    // replacing the plan does not touch todos
    const before = (await s.listTodos(p.id)).length;
    await db.replaceProjectPlan(p.id, { blocks: [], clearExisting: true });
    assert.equal((await s.listTodos(p.id)).length, before);

    // project delete cascades
    await db.deleteProject(other.id);
    assert.equal((await db.sql('SELECT count(*)::int AS n FROM todos WHERE project_id = $1', [other.id])).rows[0].n, 0);

    void UNCONDITIONAL;
  } finally {
    await db.close();
  }
});

test('Todo store: branching a project copies its todos, re-linked to the copied blocks', async () => {
  const db = await openTestDb();
  try {
    const p = await db.createProject({ name: 'Trip', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01'] });
    const blk = await db.createBlock({ projectId: p.id, startUtc: T0, endUtc: T0 + H, topic: 'Senso-ji' });
    const afterVersion = (await db.listProjectVersions(p.id))[0]; // has only `blk`
    const later = await db.createBlock({ projectId: p.id, startUtc: T0 + 2 * H, endUtc: T0 + 3 * H, topic: 'Added after the version' });
    const s = db.store;
    const [one, two] = await s.createTodos(
      p.id,
      [{ title: 'linked' }, { title: 'to later block' }, { title: 'project-wide' }],
      'user'
    );
    await s.updateTodo(one.id, 1, { blockId: blk.id, done: true }, 'user');
    await s.updateTodo(two.id, 1, { blockId: later.id }, 'user');

    const branch = await db.branchProjectFromVersion(p.id, afterVersion.id);
    const copied = await s.listTodos(branch.id);
    assert.deepEqual(copied.map((t) => t.title), ['linked', 'to later block', 'project-wide'], 'order is kept');
    assert.ok(copied.every((t) => t.version === 1 && t.id !== one.id), 'copies are new todos starting at version 1');
    assert.equal(copied[0].done, true);
    const newBlocks = await db.listBlocks(branch.id);
    assert.equal(copied[0].blockId, newBlocks.find((b) => b.topic === 'Senso-ji')!.id, 'linked to the copied block, not the original');
    assert.equal(copied[1].blockId, null, 'a todo whose block is not in that version becomes project-wide');
    assert.equal(copied[2].blockId, null);
    // the source is untouched
    assert.equal((await s.listTodos(p.id)).length, 3);
    assert.equal((await s.getTodo(one.id))!.blockId, blk.id);
  } finally {
    await db.close();
  }
});

test('Todo REST: CRUD with If-Match versions, ordering, conflicts, isolation, no project version', async () => {
  const srv = await startServer();
  try {
    const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(`${srv.base}${url}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        // not json
      }
      return { status: res.status, json, headers: res.headers };
    };
    const p = (await call('POST', '/api/projects', { name: 'Trip', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01'] })).json;
    const q = (await call('POST', '/api/projects', { name: 'Other', homeTimezone: 'Asia/Tokyo' })).json;
    const root = `/api/projects/${p.id}`;
    const projectToken = async () => (await call('GET', root)).headers.get('x-project-version');
    const tokenBefore = await projectToken();

    // create
    assert.equal((await call('POST', `${root}/todos`, { title: '' })).status, 400);
    assert.equal((await call('POST', `${root}/todos`, { title: 'x', blockId: 'nope' })).status, 400);
    const a = await call('POST', `${root}/todos`, { title: 'Reserve dinner' });
    assert.equal(a.status, 201);
    assert.equal(a.json.version, 1);
    assert.equal(a.json.createdBy, 'user');
    const b = (await call('POST', `${root}/todos`, { title: 'Second' })).json;
    const c = (await call('POST', `${root}/todos`, { title: 'Zeroth', to: 'start' })).json;
    assert.deepEqual((await call('GET', `${root}/todos`)).json.todos.map((t: any) => t.title), ['Zeroth', 'Reserve dinner', 'Second']);

    // versions are required on change
    const noMatch = await call('PATCH', `${root}/todos/${a.json.id}`, { done: true });
    assert.equal(noMatch.status, 428);
    assert.equal(noMatch.json.code, 'version_required');
    assert.equal((await call('PATCH', `${root}/todos/${a.json.id}`, { done: true }, { 'If-Match': 'abc' })).status, 400);
    assert.equal((await call('DELETE', `${root}/todos/${a.json.id}`)).status, 428);

    // update, then a stale update conflicts and returns the current todo
    const done = await call('PATCH', `${root}/todos/${a.json.id}`, { done: true }, { 'If-Match': '1' });
    assert.equal(done.status, 200);
    assert.equal(done.json.done, true);
    assert.equal(done.json.doneBy, 'user');
    assert.equal(done.json.version, 2);
    const stale = await call('PATCH', `${root}/todos/${a.json.id}`, { title: 'late' }, { 'If-Match': '1' });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.code, 'todo_conflict');
    assert.equal(stale.json.todo.version, 2);
    assert.equal(stale.json.todo.done, true);
    assert.equal((await call('DELETE', `${root}/todos/${a.json.id}`, undefined, { 'If-Match': '1' })).status, 409);
    assert.equal((await call('PATCH', `${root}/todos/${a.json.id}`, { title: 'ok' }, { 'If-Match': '"2"' })).status, 200, 'quoted ETag style is accepted');

    // move
    const moved = await call('PATCH', `${root}/todos/${b.id}`, { move: { beforeId: c.id } }, { 'If-Match': '1' });
    assert.equal(moved.status, 200);
    assert.deepEqual((await call('GET', `${root}/todos`)).json.todos.map((t: any) => t.title), ['Second', 'Zeroth', 'ok']);
    assert.equal((await call('PATCH', `${root}/todos/${b.id}`, { move: { afterId: 'todo_missing' } }, { 'If-Match': '2' })).status, 404);

    // isolation: another project's todo is invisible here
    const foreign = (await call('POST', `/api/projects/${q.id}/todos`, { title: 'private' })).json;
    assert.equal((await call('PATCH', `${root}/todos/${foreign.id}`, { done: true }, { 'If-Match': '1' })).status, 404);
    assert.equal((await call('DELETE', `${root}/todos/${foreign.id}`, undefined, { 'If-Match': '1' })).status, 404);
    assert.equal((await call('GET', `/api/projects/${q.id}/todos`)).json.todos.length, 1);
    assert.equal((await call('PATCH', `${root}/todos/todo_missing`, { done: true }, { 'If-Match': '1' })).status, 404);

    // the project version never moved
    assert.equal(await projectToken(), tokenBefore, 'todos do not change the project version');

    // delete
    const del = await call('DELETE', `${root}/todos/${c.id}`, undefined, { 'If-Match': '1' });
    assert.equal(del.status, 200);
    assert.deepEqual(del.json, { deleted: true });
    assert.equal((await call('DELETE', `${root}/todos/${c.id}`, undefined, { 'If-Match': '1' })).status, 404);
  } finally {
    await srv.stop();
  }
});

test('Todo MCP tools: list/create/update/done/move/delete, per-todo versions, conflicts, scoping', async () => {
  const db = await openTestDb();
  const clients: Array<() => Promise<unknown>> = [];
  const connect = async (scope: { sessionId?: string; projectId?: string }) => {
    const server = createTripPlannerMcpServer(scope, { store: db.store, hub: db.hub });
    const client = new Client({ name: 'todo-test', version: '1.0.0' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(sT), client.connect(cT)]);
    clients.push(() => Promise.all([client.close(), server.close()]));
    return async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
      const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text?: string }> };
      const t = r.content[0]?.text ?? '';
      try {
        return JSON.parse(t);
      } catch {
        return { error: t };
      }
    };
  };
  try {
    const p = await db.createProject({ name: 'Tokyo', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01'] });
    const other = await db.createProject({ name: 'Other', homeTimezone: 'Asia/Tokyo' });
    const blk = await db.createBlock({ projectId: p.id, startUtc: T0, endUtc: T0 + H, topic: 'Senso-ji' });
    const call = await connect({ projectId: p.id });
    const callOther = await connect({ projectId: other.id });

    const names = (await (await (async () => {
      const server = createTripPlannerMcpServer({ projectId: p.id }, { store: db.store, hub: db.hub });
      const client = new Client({ name: 'x', version: '1' });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(sT), client.connect(cT)]);
      clients.push(() => Promise.all([client.close(), server.close()]));
      return client;
    })()).listTools()).tools.map((t) => t.name);
    for (const n of ['list_todos', 'create_todo', 'update_todo', 'set_todo_done', 'move_todo', 'delete_todo']) assert.ok(names.includes(n), `tool ${n} is registered`);

    // create: no project baseVersion needed; attributed to the agent
    const versionBefore = await db.currentVersion(p.id);
    const made = await call('create_todo', { title: 'Book Haruka tickets', blockId: blk.id });
    assert.ok(!made.error, made.error);
    assert.equal(made.todo.createdBy, 'agent');
    assert.equal(made.todo.blockTopic, 'Senso-ji');
    assert.equal(made.todo.version, 1);
    const second = (await call('create_todo', { title: 'Second' })).todo;
    const first = (await call('create_todo', { title: 'First', position: 'start' })).todo;
    assert.equal(await db.currentVersion(p.id), versionBefore, 'todo tools do not bump the project version');

    const listed = await call('list_todos');
    assert.deepEqual(listed.todos.map((t: any) => t.title), ['First', 'Book Haruka tickets', 'Second']);
    assert.equal(listed.open, 3);
    assert.deepEqual((await call('list_todos', { blockId: blk.id })).todos.map((t: any) => t.title), ['Book Haruka tickets']);

    // done: requires the todo's version
    const missingVersion = await call('set_todo_done', { todoId: made.todo.id, done: true });
    assert.match(missingVersion.error, /version/i, 'version is a required argument');
    const ok = await call('set_todo_done', { todoId: made.todo.id, version: made.todo.version, done: true });
    assert.equal(ok.todo.done, true);
    assert.equal(ok.todo.doneBy, 'agent');
    assert.equal(ok.todo.version, 2);
    assert.equal((await call('list_todos', { status: 'open' })).todos.length, 2);
    assert.equal((await call('list_todos', { status: 'done' })).todos.length, 1);

    // a stale version conflicts and shows the current todo
    const stale = await call('update_todo', { todoId: made.todo.id, version: 1, title: 'Late' });
    assert.equal(stale.code, 'todo_conflict');
    assert.equal(stale.todo.version, 2);
    assert.equal(stale.todo.title, 'Book Haruka tickets');

    // a user change in between is caught the same way
    await db.store.updateTodo(second.id, second.version, { title: 'Second (edited by user)' }, 'user');
    const lost = await call('set_todo_done', { todoId: second.id, version: second.version, done: true });
    assert.equal(lost.code, 'todo_conflict');
    assert.equal(lost.todo.title, 'Second (edited by user)');

    // update title / re-link / un-link
    const renamed = await call('update_todo', { todoId: second.id, version: lost.todo.version, title: 'Renamed', blockId: blk.id });
    assert.equal(renamed.todo.title, 'Renamed');
    assert.equal(renamed.todo.blockId, blk.id);
    const unlinked = await call('update_todo', { todoId: second.id, version: renamed.todo.version, blockId: null });
    assert.equal(unlinked.todo.blockId, null);
    const badBlock = await call('update_todo', { todoId: second.id, version: unlinked.todo.version, blockId: 'nope' });
    assert.match(badBlock.error, /not found in this project/);

    // move
    const moved = await call('move_todo', { todoId: second.id, version: unlinked.todo.version, beforeTodoId: first.id });
    assert.ok(!moved.error, moved.error);
    assert.deepEqual((await call('list_todos')).todos.map((t: any) => t.id), [second.id, first.id, made.todo.id]);
    assert.match((await call('move_todo', { todoId: second.id, version: moved.todo.version })).error, /afterTodoId, beforeTodoId or position/);

    // scoping: another project's agent cannot touch these todos
    const cross = await callOther('set_todo_done', { todoId: first.id, version: first.version, done: true });
    assert.match(cross.error, /not found in project/);
    assert.equal((await db.store.getTodo(first.id))!.done, false);

    // the plan and active context show todos
    const plan = await call('get_project_plan');
    assert.equal(plan.todos.length, 3);
    assert.equal(plan.todos[0].id, second.id);
    const sess = await db.createSession(p.id);
    await db.updateSessionState(sess.sessionId, { activeBlockId: blk.id });
    const ctx = await (await connect({ sessionId: sess.sessionId }))('get_active_context');
    assert.deepEqual(ctx.todoCounts, { open: 2, done: 1 });
    assert.deepEqual(ctx.activeBlockTodos.map((t: any) => t.id), [made.todo.id]);
    const snap = await db.getSnapshot(sess.sessionId);
    assert.deepEqual(snap.todos.map((t) => t.id), [second.id, first.id, made.todo.id], 'the UI snapshot carries todos in display order');

    // a todo whose block is gone reads as project-wide
    await db.deleteBlock(blk.id);
    const orphan = (await call('list_todos')).todos.find((t: any) => t.id === made.todo.id);
    assert.equal(orphan.blockId, null);
    assert.equal(orphan.blockTopic, null);

    // delete
    const cur = (await call('list_todos')).todos.find((t: any) => t.id === first.id);
    assert.equal((await call('delete_todo', { todoId: first.id, version: cur.version + 5 })).code, 'todo_conflict');
    const del = await call('delete_todo', { todoId: first.id, version: cur.version });
    assert.equal(del.deleted, true);
    assert.equal((await call('list_todos')).todos.length, 2);
  } finally {
    for (const close of clients) await close().catch(() => {});
    await db.close();
  }
});
