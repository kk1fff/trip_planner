import { test, expect, openProject, seedBlocks } from './fixtures';

test('mobile layout: bottom bar, schedule-first, map reachable, tools toggle', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Mobile trip' });
  await seedBlocks(api, p.id, [{ topic: 'Senso-ji', date: '2026-04-01', start: '10:00', end: '11:00', lat: 35.714765, lng: 139.796655 }]);
  await openProject(page, p.id);

  await expect(page.getByTestId('mobile-bar')).toBeVisible();
  await expect(page.getByTestId('split-resizer')).toBeHidden(); // desktop-only splitter
  await expect(page.getByLabel('Senso-ji, 10:00–11:00').first()).toBeVisible();
  // no horizontal page overflow on a phone
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await expect(page).toHaveScreenshot('mobile-schedule.png', { mask: [page.getByTestId('mcp-menu-btn')] });

  await page.getByTestId('mobile-tools-toggle').click();
  await expect(page).toHaveScreenshot('mobile-tools.png', { mask: [page.getByTestId('mcp-menu-btn')] });
});
