import { test, expect, openProject, seedBlocks } from './fixtures';

test('desktop: a selected transition shows the straight-line distance on its map line', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Transition distance' });
  await seedBlocks(api, p.id, [
    { topic: 'Senso-ji', date: '2026-04-01', start: '09:00', end: '10:00', lat: 35.7148, lng: 139.7967 },
    { topic: 'Walk to Skytree', date: '2026-04-01', start: '10:00', end: '10:30', kind: 'transition', travelMode: 'walking', durationText: '30 min' },
    { topic: 'Skytree', date: '2026-04-01', start: '10:30', end: '12:00', lat: 35.7101, lng: 139.8107 },
  ] as any);
  await openProject(page, p.id);
  await expect(page.locator('.leaflet-marker-icon').first()).toBeVisible();
  await page.getByLabel(/^Walk to Skytree,/).first().click();
  const pill = page.getByTestId('leg-distance');
  await expect(pill).toBeVisible();
  await expect(pill).toHaveText(/^1\.\d km$|^\d+(\.\d)? mi$/); // ~1.4 km straight line
  await expect(page.getByTestId('map-route-dock')).not.toContainText('Total'); // the dock total is for routes, not a transition
});
