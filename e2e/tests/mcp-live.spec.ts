import { test, expect, openProject, readSessionId, connectMcp, seedBlocks } from './fixtures';

test('an MCP agent edits the trip and the open browser updates live; the agent sees what the user selects', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Live MCP' });
  const [seed] = await seedBlocks(api, p.id, [{ topic: 'Hotel breakfast', date: '2026-04-01', start: '08:00', end: '09:00', lat: 35.69, lng: 139.7 }]);
  await openProject(page, p.id);
  const sessionId = await readSessionId(page);
  const mcp = await connectMcp({ sessionId });
  try {
    const info = await mcp.call('get_session_info');
    expect(info.connectionScope).toBe('session');
    expect(info.scopedSessionId).toBe(sessionId);
    expect(info.resolved.mode).toBe('session');

    // agent creates a block -> appears without a reload, flagged as edited by MCP
    const created = await mcp.call('create_block', {
      date: '2026-04-01', startTime: '10:00', endTime: '11:30', topic: 'Senso-ji', location: 'Asakusa', lat: 35.714765, lng: 139.796655,
      category: 'sightseeing', places: [{ type: 'shop', title: 'Nakamise-dori' }],
    });
    expect(created.error).toBeUndefined();
    const seg = page.getByLabel('Senso-ji, 10:00–11:30').first();
    await expect(seg).toBeVisible();
    await expect(seg.getByLabel('Edited by MCP')).toBeVisible();
    await expect(page.getByText('2026-04-01 · 2 stops')).toBeVisible();

    // agent augments it; the browser reflects the new title and time
    const blockId = created.created.id;
    expect(blockId).toMatch(/^blk_/);
    await mcp.call('augment_block', { blockId, topic: 'Senso-ji Temple', endTime: '12:00', appendNotes: 'Closes 17:00' });
    await expect(page.getByLabel('Senso-ji Temple, 10:00–12:00').first()).toBeVisible();

    // user selects blocks in order (shift-click) -> agent sees the ordered selection and focus
    await page.getByLabel('Hotel breakfast, 08:00–09:00').first().click({ modifiers: ['Shift'] });
    await page.getByLabel('Senso-ji Temple, 10:00–12:00').first().click({ modifiers: ['Shift'] });
    await expect(page.getByTestId('map-route-dock')).toContainText('Senso-ji Temple');
    await expect
      .poll(async () => (await mcp.call('get_active_context')).orderedSelectedNodes?.map((n: { block?: { topic: string } }) => n.block?.topic), { timeout: 5000 })
      .toEqual(['Hotel breakfast', 'Senso-ji Temple']);

    // agent deletes the seed block -> disappears live
    await mcp.call('delete_block', { blockId: seed.id });
    await expect(page.getByLabel('Hotel breakfast, 08:00–09:00')).toHaveCount(0);
    await expect(page.getByText('2026-04-01 · 1 stops')).toBeVisible();

    // agent rebuilds the whole plan atomically
    const plan = await mcp.call('build_full_plan', {
      name: 'Kyoto weekend', homeTimezone: 'Asia/Tokyo', dates: ['2026-05-01', '2026-05-02'],
      hotels: [{ slot: 'start', localDate: '2026-05-01', localTime: '09:00', name: 'Ryokan Kyoto' }],
      blocks: [
        { date: '2026-05-01', startTime: '10:00', endTime: '12:00', topic: 'Kinkaku-ji', lat: 35.0394, lng: 135.7292 },
        { date: '2026-05-02', startTime: '09:00', endTime: '11:00', topic: 'Fushimi Inari', lat: 34.9671, lng: 135.7727 },
      ],
    });
    expect(plan.blocksCreated).toBe(2);
    await expect(page.getByLabel('Kinkaku-ji, 10:00–12:00').first()).toBeVisible();
    await expect(page.getByLabel('Fushimi Inari, 09:00–11:00').first()).toBeVisible();
    await expect(page.getByLabel('Senso-ji Temple, 10:00–12:00')).toHaveCount(0);
    await expect(page.getByText('2026-05-01 · 1 stops')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Kyoto weekend' })).toBeVisible();
  } finally {
    await mcp.close();
  }
});

test('project-mode MCP (no session) has full write access but no user context', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Project mode' });
  await openProject(page, p.id);
  const mcp = await connectMcp({ projectId: p.id });
  try {
    await mcp.call('create_block', { date: '2026-04-02', startTime: '14:00', endTime: '15:00', topic: 'Museum' });
    await expect(page.getByLabel('Museum, 14:00–15:00').first()).toBeVisible();
    const ctx = await mcp.call('get_active_context');
    expect(ctx.mode).toBe('project');
    expect(ctx.orderedSelectedNodes ?? []).toEqual([]);
  } finally {
    await mcp.close();
  }
});

test('MCP is scoped to its project: it cannot touch another project\'s blocks', async ({ page, api }) => {
  const a = await api.createProject({ name: 'Project A' });
  const b = await api.createProject({ name: 'Project B' });
  const [bBlock] = await seedBlocks(api, b.id, [{ topic: 'B only', date: '2026-04-01', start: '10:00', end: '11:00' }]);
  await openProject(page, a.id);
  const mcp = await connectMcp({ projectId: a.id });
  try {
    const res = await mcp.call('delete_block', { blockId: bBlock.id });
    expect(res.deleted).toBe(false);
    const still = await api.get(`/api/projects/${b.id}/versions`);
    expect(still.every((v: { action: string }) => v.action !== 'mcp:delete_block')).toBe(true);
    await expect(page.getByLabel('B only, 10:00–11:00')).toHaveCount(0);
  } finally {
    await mcp.close();
  }
});
