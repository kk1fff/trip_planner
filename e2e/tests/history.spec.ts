import { test, expect, openProject, readSessionId, connectMcp, seedBlocks } from './fixtures';

test('history lists human and agent edits, previews a version, restores it, and branches a new project', async ({ page, api }) => {
  const p = await api.createProject({ name: 'History trip' });
  await seedBlocks(api, p.id, [{ topic: 'Temple', date: '2026-04-01', start: '10:00', end: '11:00' }]);
  await openProject(page, p.id);
  const mcp = await connectMcp({ sessionId: await readSessionId(page) });
  try {
    await mcp.call('create_block', { date: '2026-04-01', startTime: '13:00', endTime: '14:00', topic: 'Agent lunch' });
    await expect(page.getByLabel('Agent lunch, 13:00–14:00').first()).toBeVisible();

    await page.getByTestId('history-toggle-btn').click();
    const panel = page.getByTestId('history-panel');
    await expect(panel).toBeVisible();

    // filters split human vs agent revisions
    await panel.getByTestId('history-filter-agent').click();
    const agentItems = panel.locator('[data-testid^="version-item-v"]');
    await expect(agentItems).toHaveCount(1);
    await expect(agentItems.first()).toContainText(/create_block|Agent lunch|\+1/i);
    await panel.getByTestId('history-filter-user').click();
    await expect(panel.locator('[data-testid^="version-item-v"]').first()).toBeVisible();
    await panel.getByTestId('history-filter-all').click();

    // name a checkpoint for the current state
    await panel.getByPlaceholder(/Name checkpoint/).fill('With lunch');
    await panel.getByRole('button', { name: 'Save', exact: true }).click();
    await panel.getByTestId('history-filter-checkpoints').click();
    await expect(panel.locator('[data-testid^="version-item-v"]')).toHaveCount(1);
    await expect(panel).toContainText('With lunch');
    await panel.getByTestId('history-filter-all').click();

    // the agent then deletes the lunch; the browser follows
    const lunchId = (await mcp.call('get_project_plan')).blocks?.find((b: { topic: string }) => b.topic === 'Agent lunch')?.id;
    expect(lunchId).toBeTruthy();
    await mcp.call('delete_block', { blockId: lunchId });
    await expect(page.getByLabel('Agent lunch, 13:00–14:00')).toHaveCount(0);

    // preview the checkpoint, then restore it
    await panel.getByTestId('history-filter-checkpoints').click();
    await panel.locator('[data-testid^="version-item-v"]').first().click();
    await expect(panel.getByTestId('version-detail-box')).toBeVisible();
    await panel.getByTestId('restore-version-btn').click();
    await expect(page.getByLabel('Agent lunch, 13:00–14:00').first()).toBeVisible();
    const versions = await api.get(`/api/projects/${p.id}/versions`);
    expect(versions[0].action).toBe('restore_version');
    expect(versions[0].actor).toBe('user');

    // branching copies the version into a new, independent project and navigates there
    await panel.getByTestId('history-filter-checkpoints').click();
    await panel.locator('[data-testid^="version-item-v"]').first().click();
    await panel.getByTestId('branch-version-btn').click();
    await page.waitForURL((u) => /\/p\/[0-9a-f-]{36}$/.test(u.pathname) && !u.pathname.endsWith(p.id));
    const branchId = page.url().split('/p/')[1];
    expect(branchId).not.toBe(p.id);
    await expect(page.getByLabel('Agent lunch, 13:00–14:00').first()).toBeVisible();
    await expect(page.getByLabel('Temple, 10:00–11:00').first()).toBeVisible();

    // editing the branch leaves the original untouched
    await mcp.close();
    const mcpB = await connectMcp({ projectId: branchId });
    try {
      await mcpB.call('create_block', { date: '2026-04-02', startTime: '09:00', endTime: '10:00', topic: 'Branch only' });
    } finally {
      await mcpB.close();
    }
    await expect(page.getByLabel('Branch only, 09:00–10:00').first()).toBeVisible();
    const orig = await api.get(`/api/projects/${p.id}/versions`);
    expect(orig.every((v: { summary: string }) => !/Branch only/.test(v.summary))).toBe(true);
  } finally {
    await mcp.close().catch(() => undefined);
  }
});
