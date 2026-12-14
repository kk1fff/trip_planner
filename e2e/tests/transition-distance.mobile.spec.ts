import { test, expect, seedBlocks, type Api } from './fixtures';
import type { Page } from '@playwright/test';

async function seed(api: Api, far = false) {
  const p = await api.createProject({ name: 'Transition fit' });
  await seedBlocks(api, p.id, [
    { topic: 'Senso-ji', date: '2026-04-01', start: '09:00', end: '10:00', lat: 35.7148, lng: 139.7967 },
    { topic: 'Walk to Skytree', date: '2026-04-01', start: '10:00', end: '10:30', kind: 'transition', travelMode: 'walking', durationText: '30 min' },
    // far: a stop in Kyoto so both ends only fit at a much lower zoom
    { topic: 'Skytree', date: '2026-04-01', start: '10:30', end: '12:00', lat: far ? 35.0116 : 35.7101, lng: far ? 135.7681 : 139.8107 },
  ] as any);
  return p.id;
}

async function openTransition(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(page.getByTestId('phone-list')).toBeVisible();
  await page.getByLabel(/^Transition: Walk to Skytree/).click();
  await page.getByTestId('sheet-title').click();
  await expect(page.getByTestId('phone-map-canvas')).toBeVisible();
}


/** The chip's box must contain its own text (a 0-width Leaflet icon holder once squeezed it to ~20px). */
async function expectChipFits(chip: import('@playwright/test').Locator) {
  const m = await chip.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const small = el.querySelector('small')!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el.firstChild!);
    const t = range.getBoundingClientRect();
    return { w: r.width, overflow: el.scrollWidth - el.clientWidth, smallW: small.width, textW: t.width, left: Math.min(small.left, t.left) - r.left, right: r.right - Math.max(small.right, t.right) };
  });
  expect(m.overflow).toBeLessThanOrEqual(1);
  expect(m.w).toBeGreaterThan(m.smallW); // wider than "straight line" alone (plus padding)
  expect(m.left).toBeGreaterThanOrEqual(0);
  expect(m.right).toBeGreaterThanOrEqual(0);
}

const pin = (page: Page, title: string) => page.locator(`.leaflet-marker-icon[title="${title}"]`);

async function insideMap(page: Page, title: string) {
  const map = (await page.getByTestId('phone-map-canvas').boundingBox())!;
  const b = (await pin(page, title).boundingBox())!;
  const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
  return cx > map.x && cx < map.x + map.width && cy > map.y && cy < map.y + map.height;
}

test('transition: both ends are in view, with a straight-line chip and a Distance row (no minutes)', async ({ page, api }) => {
  await openTransition(page, await seed(api));
  await expect(pin(page, 'Senso-ji')).toBeVisible();
  await expect(pin(page, 'Skytree')).toBeVisible();
  await expect.poll(() => insideMap(page, 'Senso-ji')).toBe(true);
  await expect.poll(() => insideMap(page, 'Skytree')).toBe(true);
  const chip = page.getByTestId('phone-dist-chip');
  await expect(chip).toBeVisible();
  await expectChipFits(chip);
  const text = (await chip.textContent())!;
  expect(text).toContain('straight line');
  expect(text).toMatch(/^(1\.\d km|\d(\.\d)? mi)(straight line)?$/);
  expect(text).not.toMatch(/min|walk/i);
  await page.getByTestId('sheet-up').click(); // details
  await expect(page.getByTestId('phone-transition-distance')).toHaveText(/^(1\.\d km|\d(\.\d)? mi)(straight line)?$/);
});

test('transition: a long leg zooms out so both ends still fit', async ({ page, api }) => {
  await openTransition(page, await seed(api, true));
  await expect.poll(() => insideMap(page, 'Senso-ji')).toBe(true);
  await expect.poll(() => insideMap(page, 'Skytree')).toBe(true);
  await expect(page.getByTestId('phone-dist-chip')).toContainText(/\d{3} km|\d{3} mi/); // ~370 km
});
