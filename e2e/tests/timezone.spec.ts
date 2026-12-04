import type { Page } from '@playwright/test';
import { test, expect, openProject, seedBlocks } from './fixtures';

const tzSelect = (page: Page) => page.locator('select:has(option[value="America/New_York"])').first();

test('a midnight-crossing block is split across days and re-projects when the timezone changes', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Midnight' });
  await seedBlocks(api, p.id, [{ topic: 'Night bus', date: '2026-04-01', start: '23:00', endDate: '2026-04-02', end: '01:00' }]);
  await openProject(page, p.id);

  // Tokyo: two segments, one per day, flagged as crossing midnight
  await expect(page.getByLabel('Night bus, 23:00–24:00')).toHaveCount(1);
  await expect(page.getByLabel('Night bus, 00:00–01:00')).toHaveCount(1);
  await expect(page.getByText('→ Apr 2')).toBeVisible();
  await expect(page.getByText('↳ cont.')).toBeVisible();
  await expect(page.getByText('2026-04-01 · 1 stops')).toBeVisible();

  // New York (EDT, UTC-4): the same instant is a single 10:00–12:00 block
  await tzSelect(page).selectOption('America/New_York');
  await expect(page.getByLabel('Night bus, 10:00–12:00')).toHaveCount(1);
  await expect(page.getByLabel('Night bus, 23:00–24:00')).toHaveCount(0);
  await expect(page.getByText('→ Apr 2')).toHaveCount(0);
  await expect(page.getByText('↳ cont.')).toHaveCount(0);

  // the choice is a per-session view setting: the stored block is untouched
  const snap = await (await page.request.get(`/api/projects/${p.id}`)).json();
  expect(snap.homeTimezone).toBe('Asia/Tokyo');

  // switching back restores the split
  await tzSelect(page).selectOption('Asia/Tokyo');
  await expect(page.getByLabel('Night bus, 23:00–24:00')).toHaveCount(1);
});

test('timezone selection survives a reload (stored on the session)', async ({ page, api }) => {
  const p = await api.createProject({ name: 'TZ persist' });
  await seedBlocks(api, p.id, [{ topic: 'Tea', date: '2026-04-01', start: '15:00', end: '16:00' }]);
  await openProject(page, p.id);
  await tzSelect(page).selectOption('Europe/Paris');
  await expect(page.getByLabel('Tea, 08:00–09:00')).toHaveCount(1); // 15:00 JST = 08:00 CEST
  await page.reload();
  await expect(page.getByTitle('Live SSE connected')).toBeVisible();
  await expect(page.getByLabel('Tea, 08:00–09:00')).toHaveCount(1);
});
