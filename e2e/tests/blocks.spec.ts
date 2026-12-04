import { test, expect, openProject, seedBlocks } from './fixtures';

test('create an activity block from the editor; DOM, API and day counter agree', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Create flow' });
  await openProject(page, p.id);

  await page.getByRole('button', { name: 'Activity Block', exact: true }).click();
  await page.getByPlaceholder('e.g. Senso-ji Temple & Nakamise').fill('Senso-ji Temple');
  await page.getByTestId('edit-start-time').fill('09:00');
  await page.getByTestId('edit-end-time').fill('10:30');
  await page.getByPlaceholder('Place name & city').fill('Asakusa, Tokyo');
  await page.locator('select:has(option[value="sightseeing"])').selectOption('sightseeing');
  await page.getByPlaceholder('Opening hours, ticket notes, tips...').fill('Go early');
  await page.getByRole('button', { name: 'Add Activity', exact: true }).click();

  const seg = page.getByLabel('Senso-ji Temple, 09:00–10:30').first();
  await expect(seg).toBeVisible();
  await expect(page.getByText('2026-04-01 · 1 stops')).toBeVisible();

  const versions = await api.get(`/api/projects/${p.id}/versions`);
  expect(versions.some((v: { action: string }) => v.action === 'create_block')).toBe(true);
  const created = (await (await page.request.get(`/api/projects/${p.id}/versions/${versions.find((v: { action: string }) => v.action === 'create_block').id}`)).json()).snapshot.blocks[0];
  expect(created).toMatchObject({ topic: 'Senso-ji Temple', location: 'Asakusa, Tokyo', category: 'sightseeing', notes: 'Go early', kind: 'activity', updatedBy: 'user' });
});

test('clicking a block opens it for editing; saving updates the grid and the server', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Edit flow' });
  const [blk] = await seedBlocks(api, p.id, [{ topic: 'Lunch', date: '2026-04-01', start: '12:00', end: '13:00', category: 'food' }]);
  await openProject(page, p.id);

  await page.getByLabel('Lunch, 12:00–13:00').first().click();
  // selecting a block parks the editor in the dock; expand it
  await page.getByRole('button', { name: /^Edit Activity Block · Lunch/ }).click();
  await expect(page.getByPlaceholder('e.g. Senso-ji Temple & Nakamise')).toHaveValue('Lunch');
  await page.getByPlaceholder('e.g. Senso-ji Temple & Nakamise').fill('Ramen lunch');
  await page.getByTestId('edit-end-time').fill('13:30');
  await page.getByTestId('editor-overlay').locator('button[type="submit"]').click();

  await expect(page.getByLabel('Ramen lunch, 12:00–13:30').first()).toBeVisible();
  const versions = await api.get(`/api/projects/${p.id}/versions?blockId=${blk.id}`);
  expect(versions.some((v: { action: string }) => v.action === 'update_block')).toBe(true);
  const stored = (await (await page.request.get(`/api/projects/${p.id}/versions/${versions.find((v: { action: string }) => v.action === 'update_block').id}`)).json()).snapshot.blocks.find((b: { id: string }) => b.id === blk.id);
  expect(stored.topic).toBe('Ramen lunch');
});

test('undo and redo walk back through edits', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Undo flow' });
  await seedBlocks(api, p.id, [{ topic: 'Temple', date: '2026-04-01', start: '10:00', end: '11:00' }]);
  await openProject(page, p.id);
  await expect(page.getByLabel('Temple, 10:00–11:00').first()).toBeVisible();

  // another user adds a block over REST; it arrives live over SSE
  await seedBlocks(api, p.id, [{ topic: 'Museum', date: '2026-04-01', start: '14:00', end: '15:00' }]);
  await expect(page.getByLabel('Museum, 14:00–15:00').first()).toBeVisible();
  await expect(page.getByText('2026-04-01 · 2 stops')).toBeVisible();

  await page.getByRole('button', { name: 'Undo' }).first().click();
  await expect(page.getByLabel('Museum, 14:00–15:00')).toHaveCount(0);
  await expect(page.getByText('2026-04-01 · 1 stops')).toBeVisible();

  // undo is a non-destructive restore: the server's latest version says so
  expect((await api.get(`/api/projects/${p.id}/versions`))[0].action).toBe('undo');
  await page.getByRole('button', { name: 'Redo' }).click();
  await expect(page.getByLabel('Museum, 14:00–15:00').first()).toBeVisible();
  expect((await api.get(`/api/projects/${p.id}/versions`))[0].action).toBe('redo');
});
