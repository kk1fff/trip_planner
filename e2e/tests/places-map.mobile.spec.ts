import { test, expect, seedBlocks, type Api } from './fixtures';
import type { Page } from '@playwright/test';

const D1 = '2026-04-01';

async function seedTrip(api: Api) {
  const p = await api.createProject({ name: 'Places trip' });
  await seedBlocks(api, p.id, [
    {
      topic: 'Asakusa walk', date: D1, start: '09:00', end: '12:00', lat: 35.7148, lng: 139.7967, category: 'sightseeing',
      places: [
        { type: 'sight', title: 'Kaminarimon', address: 'Asakusa', lat: 35.7111, lng: 139.7966 },
        { type: 'restaurant', title: 'Kimuraya', address: 'Nakamise', lat: 35.7128, lng: 139.7965 },
        { type: 'shop', title: 'Menchi stall', address: 'Asakusa', lat: null, lng: null },
      ],
    },
    { topic: 'Skytree', date: D1, start: '13:00', end: '15:00', lat: 35.7101, lng: 139.8107, category: 'sightseeing' },
  ] as any);
  return p.id;
}

async function openMapOn(page: Page, id: string, title: string) {
  await page.goto(`/p/${id}`);
  await expect(page.getByTestId('phone-list')).toBeVisible();
  await page.getByLabel(new RegExp(`^${title},`)).click();
  await page.getByTestId('sheet-title').click();
  await expect(page.getByTestId('phone-map-canvas')).toBeVisible();
}

const pin = (page: Page, title: string) => page.locator(`.leaflet-marker-icon[title="${title}"]`);

test('places of the selected activity are pinned; pin tap highlights, row tap drops to the map; toggle is remembered', async ({ page, api }) => {
  const id = await seedTrip(api);
  await openMapOn(page, id, 'Asakusa walk');

  // two pins (the third place has no coordinates), numbered by block order
  await expect(pin(page, 'Kaminarimon')).toBeVisible();
  await expect(pin(page, 'Kimuraya')).toBeVisible();
  await expect(pin(page, 'Menchi stall')).toHaveCount(0);
  await expect(pin(page, 'Kaminarimon')).toContainText('1');
  await expect(pin(page, 'Kimuraya')).toContainText('2');
  await expect(page.getByTestId('phone-places-toggle')).toContainText('3');

  // tap a pin: its name shows on the map
  await pin(page, 'Kimuraya').click();
  await expect(page.locator('.leaflet-tooltip').filter({ hasText: '2. Kimuraya' })).toBeVisible();

  // details: the row is highlighted; the unpinned row says so and can't be tapped
  await page.getByTestId('sheet-up').click();
  await expect(page.getByTestId('phone-sheet')).toHaveAttribute('data-level', '3');
  const rows = page.getByTestId('phone-place-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(1)).toHaveAttribute('data-focused', 'true');
  await expect(rows.nth(2)).toContainText('no pin');
  await expect(rows.nth(2).locator('button').first()).toBeDisabled();

  // tapping another row focuses it AND drops the sheet to the map level
  await rows.nth(0).locator('button').first().click();
  await expect(page.getByTestId('phone-sheet')).toHaveAttribute('data-level', '2');
  await expect(page.locator('.leaflet-tooltip').filter({ hasText: '1. Kaminarimon' })).toBeVisible();

  // hide places: pins go, the choice survives a reload
  await page.getByTestId('phone-places-toggle').click();
  await expect(pin(page, 'Kaminarimon')).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId('phone-list')).toBeVisible();
  await expect(page.getByTestId('phone-map-canvas')).toBeVisible();
  await expect(page.getByTestId('phone-places-toggle')).toHaveAttribute('aria-pressed', 'false');
  await expect(pin(page, 'Kaminarimon')).toHaveCount(0);
  await page.getByTestId('phone-places-toggle').click();
  await expect(pin(page, 'Kaminarimon')).toBeVisible();
});

test('an activity without places shows no toggle and no place pins', async ({ page, api }) => {
  const id = await seedTrip(api);
  await openMapOn(page, id, 'Skytree');
  await expect(page.getByTestId('phone-places-toggle')).toHaveCount(0);
  await expect(page.locator('.leaflet-marker-icon[title="Kaminarimon"]')).toHaveCount(0);
});
