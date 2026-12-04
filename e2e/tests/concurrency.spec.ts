import { test, expect, connectMcp, jst } from './fixtures';

// Against the real stack (app container + Postgres container): the version rules hold end to end,
// for the browser's REST calls and the agent's MCP calls alike.
test('writes must state their base version; stale overlapping edits are refused, unrelated ones rebase', async ({ request, api }) => {
  const p = await api.createProject({ name: 'Versions' });
  const root = `/api/projects/${p.id}`;
  const token = async () => (await request.get(root)).headers()['x-project-version'];
  const body = (topic: string, h: number) => ({ startUtc: jst('2026-04-01', `${h}:00`), endUtc: jst('2026-04-01', `${h + 1}:00`), topic });

  // no token -> 428, and the response says what to retry with
  const none = await request.post(`${root}/blocks`, { data: body('x', 9) });
  expect(none.status()).toBe(428);
  expect((await none.json()).versionToken).toBe(await token());

  // a bare number, however plausible, is not a token
  expect((await request.post(`${root}/blocks`, { data: body('x', 9), headers: { 'If-Match': '1' } })).status()).toBe(409);

  const stale = await token();
  const a = await (await request.post(`${root}/blocks`, { data: body('A', 9), headers: { 'If-Match': stale } })).json();
  // the same (now stale) token again: A's creation touched only A, so another new block still applies
  const b = await request.post(`${root}/blocks`, { data: body('B', 11), headers: { 'If-Match': stale } });
  expect(b.status()).toBe(201);
  // two edits of A from the same version: the first lands, the second overlaps it
  const afterB = await token();
  expect((await request.patch(`${root}/blocks/${a.id}`, { data: { topic: 'A (first)' }, headers: { 'If-Match': afterB } })).status()).toBe(200);
  const clash = await request.patch(`${root}/blocks/${a.id}`, { data: { topic: 'A (second)' }, headers: { 'If-Match': afterB } });
  expect(clash.status()).toBe(409);
  expect((await clash.json()).code).toBe('conflict');
});

test('an agent holding an old version cannot overwrite the user\'s newer edit of the same block', async ({ api, request }) => {
  const p = await api.createProject({ name: 'Agent vs user' });
  const root = `/api/projects/${p.id}`;
  const blk = await api.post(`${root}/blocks`, { startUtc: jst('2026-04-01', '09:00'), endUtc: jst('2026-04-01', '10:00'), topic: 'Original' });
  const mcp = await connectMcp({ projectId: p.id });
  try {
    const plan = await mcp.call('get_project_plan');
    const seen = plan.projectVersion as string;
    expect(seen).toBeTruthy();

    // the user edits the block after the agent looked
    await api.post(`${root}/blocks`, { startUtc: jst('2026-04-01', '12:00'), endUtc: jst('2026-04-01', '13:00'), topic: 'Unrelated' });
    const cur = (await request.get(root)).headers()['x-project-version'];
    const patched = await request.patch(`${root}/blocks/${blk.id}`, { data: { topic: 'User edit' }, headers: { 'If-Match': cur } });
    expect(patched.ok()).toBeTruthy();

    // agent's edit of the same block, from the old version: refused with the current token
    const refused = await mcp.call('augment_block', { blockId: blk.id, topic: 'Agent edit', baseVersion: seen });
    expect(refused.code).toBe('conflict');
    expect(refused.projectVersion).toBeTruthy();
    const after = await mcp.call('get_project_plan');
    expect(after.blocks.find((b: { id: string }) => b.id === blk.id).topic).toBe('User edit');

    // retrying with the token it was handed works
    const retried = await mcp.call('augment_block', { blockId: blk.id, topic: 'Agent edit', baseVersion: refused.projectVersion });
    expect(retried.error).toBeUndefined();
  } finally {
    await mcp.close();
  }
});
