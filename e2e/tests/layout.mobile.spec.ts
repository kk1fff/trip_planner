import { test, expect, openProject, seedBlocks, type Api } from './fixtures';
import type { Page } from '@playwright/test';

const D1 = '2026-04-01';
const D2 = '2026-04-02';

/** A two-day Tokyo trip with a start hotel, three activities, a transition and a todo. */
async function seedTrip(api: Api) {
  const p = await api.createProject({ name: 'Mobile trip' });
  await api.put(`/api/projects/${p.id}/hotels`, { slot: 'start', localDate: D1, localTimezone: 'Asia/Tokyo', localTime: '08:45', name: 'Hotel Gracery', address: '1-19-1 Kabukicho', lat: 35.695, lng: 139.701 });
  const [senso, , tower] = await seedBlocks(api, p.id, [
    { topic: 'Senso-ji', date: D1, start: '10:00', end: '11:30', lat: 35.714765, lng: 139.796655, address: '2-3-1 Asakusa', location: 'Asakusa', category: 'sightseeing', notes: 'Quiet before 10:30.' },
    { topic: 'Walk to Skytree', date: D1, start: '11:30', end: '12:00', kind: 'transition', travelMode: 'walking', durationText: '30 min' },
    { topic: 'Tokyo Skytree', date: D1, start: '13:00', end: '14:00', lat: 35.710063, lng: 139.8107, address: '1-1-2 Oshiage', category: 'sightseeing' },
    { topic: 'Meiji Jingu', date: D2, start: '09:00', end: '10:30', lat: 35.676, lng: 139.699, category: 'sightseeing' },
    { topic: 'Takeshita Street', date: D2, start: '11:00', end: '12:30', lat: 35.671, lng: 139.705, category: 'activity' },
    { topic: 'Afuri Ramen', date: D2, start: '12:45', end: '13:45', lat: 35.669, lng: 139.707, category: 'food' },
    { topic: 'Nezu Museum', date: D2, start: '14:30', end: '16:00', lat: 35.662, lng: 139.718, category: 'sightseeing' },
    { topic: 'Omotesando Walk', date: D2, start: '16:30', end: '18:00', lat: 35.665, lng: 139.712, category: 'other' },
  ]);
  await api.post(`/api/projects/${p.id}/todos`, { title: 'Save e-ticket offline', blockId: senso.id });
  return { id: p.id, senso, tower };
}

const jstMs = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return Date.UTC(y, m - 1, d, h - 9, mi);
};

/** Opens the phone view with a frozen clock (default: before the trip starts, so no now pointer). */
async function openPhone(page: Page, id: string, at = jstMs('2026-03-20', '12:00')) {
  await page.clock.setFixedTime(at);
  await page.goto(`/p/${id}`);
  await expect(page.getByTestId('phone-list')).toBeVisible();
  await expect(page.getByTestId('sync-line')).toContainText('Saved · synced');
}

test('phone view: linear days, view-only header, folded map, no horizontal overflow', async ({ page, api }) => {
  const { id } = await seedTrip(api);
  await openPhone(page, id, jstMs('2026-03-20', '12:00'));

  await expect(page.getByTestId('view-only-tag')).toBeVisible();
  await expect(page.getByTestId('schedule-grid-body')).toHaveCount(0); // desktop tree is not mounted
  await expect(page.getByTestId('day-0')).toContainText('Day 1');
  await expect(page.getByTestId('day-1')).toContainText('Day 2');
  await expect(page.getByLabel('Senso-ji, 10:00–11:30')).toBeVisible();
  await expect(page.getByTestId('phone-map')).toHaveCount(0); // folded: no map on screen
  await expect(page.getByTestId('phone-sheet')).toBeHidden();
  await expect(page.getByTestId('now-btn')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await expect(page).toHaveScreenshot('phone-folded.png', { mask: [page.getByTestId('sync-line')] });
});

test('phone view: no editing affordances', async ({ page, api }) => {
  const { id } = await seedTrip(api);
  await openPhone(page, id);
  for (const t of ['mobile-bar', 'mcp-menu-btn', 'edit-panel', 'split-resizer', 'undo-btn', 'history-btn']) {
    await expect(page.getByTestId(t)).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: /^(Undo|History|Settings|MCP|Add)/ })).toHaveCount(0);
  // a block is a plain button, not draggable
  const card = page.getByLabel('Senso-ji, 10:00–11:30');
  await card.dragTo(page.getByLabel('Tokyo Skytree, 13:00–14:00'));
  await expect(page.getByLabel('Senso-ji, 10:00–11:30')).toBeVisible();
  const s = await page.request.get(`/api/projects/${id}`);
  expect(s.ok()).toBe(true);
  // menu: refresh + read-only todos, nothing that edits
  await page.getByTestId('phone-menu-btn').click();
  await expect(page.getByTestId('refresh-now')).toBeEnabled();
  await page.getByTestId('open-todos').click();
  await expect(page.getByTestId('phone-todos')).toContainText('Save e-ticket offline');
  await expect(page.getByTestId('phone-todos').getByRole('checkbox')).toHaveCount(0);
});

test('phone view: select -> peek -> map -> details, stepping back one level at a time', async ({ page, api }) => {
  const { id } = await seedTrip(api);
  await openPhone(page, id);
  const sheet = page.getByTestId('phone-sheet');

  await page.getByLabel('Senso-ji, 10:00–11:30').click();
  await expect(sheet).toHaveAttribute('data-level', '1');
  await expect(page.getByTestId('sheet-title')).toContainText('Senso-ji');
  await expect(page.getByTestId('phone-map')).toHaveCount(0);
  await expect(page).toHaveScreenshot('phone-peek.png', { mask: [page.getByTestId('sync-line')] });

  await page.getByTestId('sheet-up').click(); // Map
  await expect(sheet).toHaveAttribute('data-level', '2');
  await expect(page.getByTestId('phone-map-canvas')).toBeVisible();
  const vh = page.viewportSize()!.height;
  await expect.poll(async () => (await sheet.boundingBox())!.height / vh).toBeGreaterThan(0.5); // ~56% once the animation settles
  await expect.poll(async () => (await sheet.boundingBox())!.height / vh).toBeLessThan(0.62);
  // Google Maps link carries only the place + address (never the title)
  await expect(page.getByTestId('gmaps-btn')).toHaveAttribute('href', 'https://www.google.com/maps/search/?api=1&query=Asakusa%2C%202-3-1%20Asakusa');
  await expect(page.getByTestId('gmaps-btn')).toHaveAttribute('target', '_blank');
  await expect(page).toHaveScreenshot('phone-map.png', { mask: [page.getByTestId('sync-line'), page.getByTestId('phone-map')] });

  await page.getByTestId('sheet-details').click();
  await expect(sheet).toHaveAttribute('data-level', '3');
  const det = page.getByTestId('phone-details');
  await expect(det).toContainText('2-3-1 Asakusa');
  await expect(det).toContainText('Quiet before 10:30.');
  await expect(det).toContainText('Save e-ticket offline');
  await expect(det.getByRole('checkbox')).toHaveCount(0); // read-only todos
  await expect(det.getByRole('link', { name: /Open in Google Maps/ })).toHaveAttribute('href', /query=Asakusa%2C%202-3-1%20Asakusa/);
  await expect(page.getByTestId('now-btn')).toBeHidden();
  await expect(page).toHaveScreenshot('phone-details.png', { mask: [page.getByTestId('sync-line'), page.getByTestId('phone-map')] });

  // ▼ steps back one level at a time: details -> map -> peek -> folded
  await page.getByTestId('sheet-down').click();
  await expect(sheet).toHaveAttribute('data-level', '2');
  await page.getByTestId('sheet-down').click();
  await expect(sheet).toHaveAttribute('data-level', '1');
  await page.getByTestId('sheet-down').click();
  await expect(sheet).toBeHidden();
  await expect(page.getByTestId('phone-map')).toHaveCount(0);
});

test('phone view: tapping the selected item again folds everything; prev/next and the transition link', async ({ page, api }) => {
  const { id } = await seedTrip(api);
  await openPhone(page, id);
  const sheet = page.getByTestId('phone-sheet');
  const senso = page.getByLabel('Senso-ji, 10:00–11:30');
  await senso.click();
  await page.getByTestId('sheet-up').click();
  await expect(sheet).toHaveAttribute('data-level', '2');
  await senso.click();
  await expect(sheet).toBeHidden();

  await senso.click();
  await page.getByTestId('sheet-next').click(); // the transition
  await expect(page.getByTestId('sheet-title')).toContainText('Walk to Skytree');
  await page.getByTestId('sheet-up').click();
  const link = page.getByTestId('gmaps-btn');
  await expect(link).toContainText('Directions');
  const href = (await link.getAttribute('href'))!;
  expect(href).toContain('https://www.google.com/maps/dir/?api=1');
  expect(href).toContain('origin=Asakusa%2C%202-3-1%20Asakusa');
  expect(href).toContain('destination=1-1-2%20Oshiage');
  expect(href).not.toMatch(/Senso-ji|Skytree/); // titles are never sent
  expect(href.endsWith('travelmode=walking')).toBe(true);
  await page.getByTestId('sheet-prev').click();
  await expect(page.getByTestId('sheet-title')).toContainText('Senso-ji');
  await expect(page.getByTestId('gmaps-btn')).toContainText('Google Maps');
});

test('phone view: swiping the bar changes level', async ({ page, api }) => {
  const { id } = await seedTrip(api);
  await openPhone(page, id);
  const sheet = page.getByTestId('phone-sheet');
  const barBox = () => page.getByTestId('phone-sheet-bar').boundingBox();
  await page.getByLabel('Senso-ji, 10:00–11:30').click();
  const swipe = async (dy: number) => {
    // wait until the sheet has stopped moving, then drag from the middle of the bar (on the title button)
    let prev = -1;
    await expect.poll(async () => { const y = (await barBox())!.y; const still = y === prev; prev = y; return still; }).toBe(true);
    const bar = (await barBox())!;
    const x = bar.x + bar.width / 2;
    const y = bar.y + bar.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + dy / 2, { steps: 4 });
    await page.mouse.move(x, y + dy, { steps: 4 });
    await page.mouse.up();
  };
  await swipe(-60);
  await expect(sheet).toHaveAttribute('data-level', '2');
  await swipe(-60);
  await expect(sheet).toHaveAttribute('data-level', '3');
  await swipe(60);
  await expect(sheet).toHaveAttribute('data-level', '2');
});

test('phone view: day chips jump and scroll-spy keeps the active chip in sync', async ({ page, api }) => {
  const { id } = await seedTrip(api);
  await openPhone(page, id);
  await expect(page.getByTestId('day-chip-0')).toHaveAttribute('aria-current', 'true');
  await page.getByTestId('day-chip-1').click();
  await expect(page.getByTestId('day-chip-1')).toHaveAttribute('aria-current', 'true');
  await expect(page.getByLabel('Meiji Jingu, 09:00–10:30')).toBeInViewport();
  await page.waitForTimeout(1000); // past the scroll-spy lock: the chip must stay on Day 2
  await expect(page.getByTestId('day-chip-1')).toHaveAttribute('aria-current', 'true');
  await page.getByTestId('phone-list').evaluate((el) => el.scrollTo({ top: 0 }));
  await expect(page.getByTestId('day-chip-0')).toHaveAttribute('aria-current', 'true');
});

test('phone view: a last day shorter than the screen still becomes the active day', async ({ page, api }) => {
  const { id } = await seedTrip(api); // Day 3 has no blocks
  await openPhone(page, id);
  await page.getByTestId('day-chip-2').click();
  await expect(page.getByTestId('day-chip-2')).toHaveAttribute('aria-current', 'true');
  await page.waitForTimeout(1000);
  await expect(page.getByTestId('day-chip-2')).toHaveAttribute('aria-current', 'true');
});

test('phone view: renders from localStorage when the server is unreachable; offline map has pins but no tiles', async ({ page, api, context }) => {
  const { id } = await seedTrip(api);
  await openPhone(page, id);
  expect(await page.evaluate((pid) => localStorage.getItem(`tripcanvas_phone_snapshot_v1:${pid}`), id)).toContain('Senso-ji');

  // The page loads, every API call fails.
  await page.route('**/api/**', (r) => r.abort());
  await page.reload();
  await expect(page.getByTestId('phone-list')).toBeVisible();
  await expect(page.getByLabel('Senso-ji, 10:00–11:30')).toBeVisible();
  await expect(page.getByTestId('offline-banner')).toContainText('Offline');
  await expect(page.getByTestId('sync-line')).toContainText('Offline · saved copy');
  await context.setOffline(true); // the phone itself reports being offline: Refresh is disabled
  await page.getByTestId('phone-menu-btn').click();
  await expect(page.getByTestId('refresh-now')).toBeDisabled();
  await page.getByTestId('phone-menu-btn').click();
  await context.setOffline(false);

  await page.getByLabel('Senso-ji, 10:00–11:30').click();
  await page.getByTestId('sheet-up').click();
  await expect(page.getByTestId('phone-map-offline-note')).toContainText('Map tiles unavailable offline');
  await expect(page.locator('[data-testid="phone-map-canvas"] .leaflet-tile')).toHaveCount(0);
  await expect(page.locator('[data-testid="phone-map-canvas"] .trip-pin-icon').first()).toBeVisible();
  await expect(page.locator('[data-testid="phone-map-canvas"] path.leaflet-interactive, [data-testid="phone-map-canvas"] svg path').first()).toBeAttached();
  await expect(page).toHaveScreenshot('phone-offline-map.png', { mask: [page.getByTestId('sync-line')] });

  // The server is reachable again: the real Refresh action (no synthetic events) brings the live copy back.
  await page.unroute('**/api/**');
  await page.getByTestId('phone-menu-btn').click();
  await expect(page.getByTestId('refresh-now')).toBeEnabled();
  await page.getByTestId('refresh-now').click();
  await expect(page.getByTestId('offline-banner')).toHaveCount(0);
  await expect(page.getByTestId('sync-line')).toContainText('Saved · synced');
});

test('phone view: a saved copy with the wrong shape is ignored and the trip loads from the network', async ({ page, api }) => {
  const { id } = await seedTrip(api);
  await openPhone(page, id);
  await page.evaluate((pid) => {
    const k = `tripcanvas_phone_snapshot_v1:${pid}`;
    const o = JSON.parse(localStorage.getItem(k)!);
    delete o.blocks[0].places;
    localStorage.setItem(k, JSON.stringify(o));
  }, id);
  await page.reload();
  await expect(page.getByLabel('Senso-ji, 10:00–11:30')).toBeVisible();
  await expect(page.getByTestId('sync-line')).toContainText('Saved · synced');
});

test('phone view: a transient server error recovers by itself', async ({ page, api }) => {
  const { id } = await seedTrip(api);
  await openPhone(page, id);
  let fail = true;
  await page.route('**/api/projects/*/snapshot', (r) => (fail ? r.abort() : r.continue()));
  await page.reload();
  await expect(page.getByTestId('offline-banner')).toBeVisible();
  await expect(page.getByLabel('Senso-ji, 10:00–11:30')).toBeVisible(); // from the saved copy meanwhile
  fail = false;
  await expect(page.getByTestId('offline-banner')).toHaveCount(0, { timeout: 15000 }); // 5 s retry
});

test('phone view: a broken or missing localStorage never stops the app', async ({ page, api }) => {
  const { id } = await seedTrip(api);
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('denied', 'SecurityError'); } });
  });
  await page.clock.setFixedTime(jstMs('2026-03-20', '12:00'));
  await page.goto(`/p/${id}`);
  await expect(page.getByLabel('Senso-ji, 10:00–11:30')).toBeVisible();
  await expect(page.getByTestId('sync-line')).toContainText('not saved on this phone');
});

test('phone view: selection, day and sheet level are restored on reopen', async ({ page, api }) => {
  const { id } = await seedTrip(api);
  await openPhone(page, id, jstMs('2026-03-20', '12:00'));
  await page.getByLabel('Tokyo Skytree, 13:00–14:00').click();
  await page.getByTestId('sheet-up').click();
  await expect(page.getByTestId('phone-sheet')).toHaveAttribute('data-level', '2');
  await page.reload();
  await expect(page.getByTestId('phone-sheet')).toHaveAttribute('data-level', '2');
  await expect(page.getByTestId('sheet-title')).toContainText('Tokyo Skytree');
});

test.describe('now pointer', () => {
  test('in a gap: red line before the next item, Now button, timezone strip with both clocks', async ({ page, api }) => {
    const { id } = await seedTrip(api);
      await openPhone(page, id, jstMs(D1, '12:20'));
    const line = page.getByTestId('now-line');
    await expect(line).toBeVisible();
    await expect(line).toContainText('NOW 12:20');
    await expect(line).toContainText('next: Tokyo Skytree in 40 min');
    await expect(line).toContainText('phone 03:20');
    await expect(page.getByTestId('tz-strip')).toContainText('Times are Tokyo time (JST). Your phone is on UTC, 9h behind the trip.');
    await expect(page.getByTestId('day-chip-0').getByTestId('day-chip-now')).toBeVisible();
    await expect(page.getByTestId('day-chip-1').getByTestId('day-chip-now')).toHaveCount(0);
    await expect(line).toBeInViewport(); // auto-scrolled on open
    await expect(page.getByTestId('now-btn')).toHaveAttribute('data-dir', 'here');
    await expect(page).toHaveScreenshot('phone-now-gap.png', { mask: [page.getByTestId('sync-line')] });

    await page.getByTestId('phone-list').evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
    await expect(page.getByTestId('now-btn')).toHaveAttribute('data-dir', 'up');
    await page.getByTestId('now-btn').click();
    await expect(line).toBeInViewport();
  });

  test('in progress: badge, minutes left and progress replace the line; button hidden at details level', async ({ page, api }) => {
    const { id } = await seedTrip(api);
      await openPhone(page, id, jstMs(D1, '10:30'));
    await expect(page.getByTestId('now-line')).toHaveCount(0);
    await expect(page.getByTestId('now-badge')).toContainText('NOW · 60 min left');
    await expect(page).toHaveScreenshot('phone-now-in-progress.png', { mask: [page.getByTestId('sync-line')] });
    await expect(page.getByTestId('now-btn')).toBeVisible();
    await page.getByLabel('Senso-ji, 10:00–11:30').click();
    await page.getByTestId('sheet-up').click();
    await page.getByTestId('sheet-details').click();
    await expect(page.getByTestId('now-btn')).toBeHidden();
  });

  test('uses the trip timezone: 20:30Z on Apr 1 is already Apr 2 in Tokyo', async ({ page, api }) => {
    const { id } = await seedTrip(api);
      await openPhone(page, id, Date.UTC(2026, 3, 1, 20, 30));
    await expect(page.getByTestId('now-line')).toContainText('NOW 05:30');
    await expect(page.getByTestId('day-chip-1').getByTestId('day-chip-now')).toBeVisible();
    await expect(page.getByTestId('now-line')).toBeInViewport();
  });

  test('outside the trip there is no pointer and no button', async ({ page, api }) => {
    const { id } = await seedTrip(api);
      await openPhone(page, id, jstMs('2026-05-01', '12:00'));
    await expect(page.getByTestId('now-line')).toHaveCount(0);
    await expect(page.getByTestId('now-btn')).toBeHidden();
    await expect(page.getByTestId('day-chip-now')).toHaveCount(0);
  });
});
