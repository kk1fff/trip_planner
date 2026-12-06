import { test, expect, openProject, seedBlocks } from './fixtures';

test('overlapping blocks sit side by side with an overlap badge; touching blocks do not', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Lanes' });
  await seedBlocks(api, p.id, [
    { topic: 'Overlap A', date: '2026-04-01', start: '10:00', end: '12:00' },
    { topic: 'Overlap B', date: '2026-04-01', start: '11:00', end: '13:00' },
    { topic: 'Touching C', date: '2026-04-01', start: '13:00', end: '14:00' },
    { topic: 'Solo D', date: '2026-04-02', start: '10:00', end: '11:00' },
  ]);
  await openProject(page, p.id);

  const a = page.getByLabel('Overlap A, 10:00–12:00').first();
  const b = page.getByLabel('Overlap B, 11:00–13:00').first();
  const c = page.getByLabel('Touching C, 13:00–14:00').first();
  await expect(a).toBeVisible();
  const [ba, bb, bc] = await Promise.all([a.boundingBox(), b.boundingBox(), c.boundingBox()]);

  // A and B share the column: disjoint horizontally, each about half the width of a solo block
  expect(ba!.x + ba!.width).toBeLessThanOrEqual(bb!.x + 2);
  const solo = (await page.getByLabel('Solo D, 10:00–11:00').first().boundingBox())!;
  expect(ba!.width).toBeLessThan(solo.width * 0.7);
  // C touches B's end but does not overlap it, so it gets the full width back
  expect(bc!.width).toBeGreaterThan(solo.width * 0.9);

  await expect(page.getByTestId('overlap-band')).toHaveCount(1);
  await expect(page.getByTestId('overlap-badge')).toHaveCount(2);
  await expect(page).toHaveScreenshot('lanes.png', { mask: [page.getByTestId('mcp-menu-btn')] });
});

test('very short blocks switch to compact duration chips; normal ones keep their full text', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Chips' });
  await seedBlocks(api, p.id, [
    { topic: 'Quick stop', date: '2026-04-01', start: '09:00', end: '09:20' },
    { topic: 'Long visit', date: '2026-04-01', start: '11:00', end: '13:00' },
    { topic: 'Hop', date: '2026-04-01', start: '13:00', end: '13:15', kind: 'transition', travelMode: 'walking', durationText: '15 min' },
  ]);
  await openProject(page, p.id);

  await expect(page.getByTestId('activity-chip')).toHaveCount(1);
  await expect(page.getByTestId('activity-chip')).toHaveText(/20m/);
  await expect(page.getByTestId('transition-chip')).toHaveCount(1);
  await expect(page.getByTestId('transition-chip')).toHaveText(/15m/);
  // the chip owns the block: its title is not drawn as text, while the long block has no chip
  await expect(page.getByLabel('Quick stop, 09:00–09:20').first().getByTestId('activity-chip')).toHaveCount(1);
  await expect(page.getByLabel('Long visit, 11:00–13:00').first().getByTestId('activity-chip')).toHaveCount(0);
  // scoped to the grid: the todo panel's "link to block" <select> (#36) also lists block titles as <option>s
  await expect(page.getByTestId('schedule-grid-body').getByText('Quick stop', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Long visit, 11:00–13:00').first()).toContainText('Long visit');
  await expect(page).toHaveScreenshot('chips.png', { mask: [page.getByTestId('mcp-menu-btn')] });
});
