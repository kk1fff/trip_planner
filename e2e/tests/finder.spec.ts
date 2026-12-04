import { test, expect, openProject, seedBlocks } from './fixtures';

test('find-by-location: geocode via the mocked upstream, rank days, preview a draft, keep it', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Finder' });
  await seedBlocks(api, p.id, [
    { topic: 'Senso-ji', date: '2026-04-01', start: '09:00', end: '10:00', lat: 35.714765, lng: 139.796655 },
    { topic: 'Shibuya Sky', date: '2026-04-02', start: '09:00', end: '10:00', lat: 35.6585, lng: 139.7013 },
  ]);
  await openProject(page, p.id);
  const versionsBefore = (await api.get(`/api/projects/${p.id}/versions`)).length;

  await page.getByTestId('add-block-menu-btn').click();
  await page.getByTestId('find-by-location-btn').click();
  const finder = page.getByTestId('place-finder');
  await expect(finder).toBeVisible();

  // upstream failure is surfaced, not swallowed
  await page.getByTestId('finder-query').fill('upstream-error');
  await finder.locator('form button[type="submit"]').click();
  await expect(finder).toContainText('Search unavailable right now.');

  // a real query: the (mock) geocoder answers Tokyo Tower; the server proxied it
  await page.getByTestId('finder-query').fill('Tokyo Tower');
  const geocode = page.waitForResponse((r) => r.url().includes('/api/geocode') && r.ok());
  await finder.locator('form button[type="submit"]').click();
  expect(await (await geocode).json()).toEqual([expect.objectContaining({ displayName: expect.stringContaining('Tokyo Tower'), lat: 35.658581 })]);
  await expect(page.getByTestId('candidate-pin')).toBeVisible();

  // days are ranked by detour: Tokyo Tower is much closer to Shibuya than Asakusa
  const fits = finder.getByTestId('day-fit');
  await expect(fits).toHaveCount(3);
  await expect(fits.first()).toContainText('Apr 2');

  // add it to the best day -> draft preview with keep / revert
  await fits.first().getByTestId('add-to-day-btn').click();
  await expect(page.getByTestId('draft-bar')).toBeVisible();
  await expect(page.getByTestId('draft-badge')).toBeVisible();
  expect((await api.get(`/api/projects/${p.id}/versions`)).length).toBe(versionsBefore); // a draft is not persisted

  await page.getByTestId('draft-revert-btn').click();
  await expect(page.getByTestId('draft-bar')).toHaveCount(0);
  await expect(page.getByTestId('draft-badge')).toHaveCount(0);
  expect((await api.get(`/api/projects/${p.id}/versions`)).length).toBe(versionsBefore); // revert leaves nothing behind

  await fits.first().getByTestId('add-to-day-btn').click();
  await page.getByTestId('draft-keep-btn').click();
  await expect(page.getByTestId('draft-bar')).toHaveCount(0);
  await expect(page.getByLabel(/Tokyo Tower/).first()).toBeVisible();
  const versions = await api.get(`/api/projects/${p.id}/versions`);
  expect(versions.length).toBe(versionsBefore + 1);
  expect(versions[0].action).toBe('create_block');
});
