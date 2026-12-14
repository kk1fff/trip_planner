import { test, expect, seedBlocks, type Api } from './fixtures';
import type { Page } from '@playwright/test';

const D1 = '2026-04-01';

async function seedTrip(api: Api) {
  const p = await api.createProject({ name: 'Measure trip' });
  await seedBlocks(api, p.id, [
    {
      topic: 'Asakusa walk', date: D1, start: '09:00', end: '12:00', lat: 35.7148, lng: 139.7967, category: 'sightseeing',
      places: [
        { type: 'sight', title: 'Kaminarimon', address: 'Asakusa', lat: 35.7111, lng: 139.7966 },
        { type: 'restaurant', title: 'Kimuraya', address: 'Nakamise', lat: 35.7128, lng: 139.7965 },
      ],
    },
  ] as any);
  return p.id;
}

async function openMap(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(page.getByTestId('phone-list')).toBeVisible();
  await page.getByLabel(/^Asakusa walk,/).click();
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

test('measure: two tapped pins show a straight-line distance only; a third tap restarts; off clears', async ({ page, api }) => {
  const id = await seedTrip(api);
  await openMap(page, id);
  await expect(pin(page, 'Kaminarimon')).toBeVisible();

  await page.getByTestId('phone-measure-toggle').click();
  await expect(page.getByTestId('phone-measure-hint')).toContainText('Tap a pin to start');
  await pin(page, 'Kaminarimon').click();
  await expect(page.getByTestId('phone-measure-hint')).toContainText('second pin');
  await pin(page, 'Kimuraya').click();

  const chip = page.getByTestId('phone-dist-chip');
  await expect(chip).toBeVisible();
  await expect(chip).toContainText('straight line');
  await expectChipFits(chip);
  const text = (await chip.textContent())!;
  expect(text).toMatch(/^\d+ m/); // ~190 m between those two
  expect(text).not.toMatch(/min|walk/i);
  // tapping pins while measuring does not change the selection
  await expect(page.getByTestId('sheet-title')).toContainText('Asakusa walk');

  // a third pin starts over
  await pin(page, 'Kaminarimon').click();
  await expect(chip).toHaveCount(0);
  await expect(page.getByTestId('phone-measure-hint')).toContainText('second pin');

  await page.getByTestId('phone-measure-toggle').click();
  await expect(page.getByTestId('phone-measure-hint')).toHaveCount(0);
  await expect(chip).toHaveCount(0);
});

test('from you: with location shared, a straight line and distance to the selected item (and in the details)', async ({ page, api }) => {
  await page.addInitScript(() => {
    const watchers = new Set<(p: any) => void>();
    let last: any = null;
    (window as any).__gps = (lat: number, lng: number, accuracy: number) => {
      last = { coords: { latitude: lat, longitude: lng, accuracy }, timestamp: Date.now() };
      watchers.forEach((w) => w(last));
    };
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: { watchPosition: (ok: (p: any) => void) => { watchers.add(ok); if (last) ok(last); return 1; }, clearWatch: () => watchers.clear() },
    });
  });
  const id = await seedTrip(api);
  await openMap(page, id);
  await expect(page.getByTestId('phone-dist-chip')).toHaveCount(0); // nothing without sharing

  await page.getByTestId('phone-menu-btn').click();
  await page.getByTestId('menu-agent').click();
  await page.getByTestId('location-switch').click();
  await page.evaluate(() => (window as any).__gps(35.7101, 139.8107, 15));
  await expect(page.getByTestId('location-line')).toContainText('On.');
  await page.getByTestId('agent-close').click();

  const chip = page.getByTestId('phone-dist-chip');
  await expect(chip).toBeVisible();
  await expectChipFits(chip);
  await expect(chip).toContainText('km'); // Skytree-ish -> Senso-ji, about 1.4 km
  await expect(chip).not.toContainText(/min|walk/i);

  await page.getByTestId('sheet-up').click();
  await expect(page.getByTestId('phone-from-you')).toHaveText(/\d(\.\d)? km/);
});

test('one-hand zoom: double-tap and drag down zooms in, up zooms out; a plain double tap zooms in one level', async ({ page, api }) => {
  const id = await seedTrip(api);
  await openMap(page, id);
  await expect(pin(page, 'Kaminarimon')).toBeVisible();
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });

  const gap = async () => {
    const a = (await pin(page, 'Kaminarimon').boundingBox())!;
    const b = (await pin(page, 'Kimuraya').boundingBox())!;
    return Math.abs(a.y - b.y);
  };
  const box = (await page.getByTestId('phone-map-canvas').boundingBox())!;
  const x = box.x + box.width - 40; // empty map, away from pins and buttons
  const y = box.y + box.height / 2;

  const before = await gap();
  await touch('touchStart', x, y);
  await touch('touchEnd', x, y);
  await touch('touchStart', x, y);
  for (let i = 1; i <= 9; i++) await touch('touchMove', x, y + i * 10); // drag down 90px = +1 level
  await touch('touchEnd', x, y + 90);
  await expect.poll(gap, { timeout: 5000 }).toBeGreaterThan(before * 1.8);

  const mid = await gap();
  await touch('touchStart', x, y);
  await touch('touchEnd', x, y);
  await touch('touchStart', x, y);
  for (let i = 1; i <= 9; i++) await touch('touchMove', x, y - i * 5); // drag up 45px = -0.5 level
  await touch('touchEnd', x, y - 45);
  await expect.poll(gap, { timeout: 5000 }).toBeLessThan(mid * 0.85);

  const now = await gap();
  await touch('touchStart', x, y);
  await touch('touchEnd', x, y);
  await touch('touchStart', x, y);
  await touch('touchEnd', x, y);
  await expect.poll(gap, { timeout: 5000 }).toBeGreaterThan(now * 1.6);
});
