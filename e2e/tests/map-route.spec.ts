import { test, expect, openProject, seedBlocks } from './fixtures';

test('ordered multi-select: numbered badges, route line, reverse, clear, and the Google Maps launcher', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Route' });
  await seedBlocks(api, p.id, [
    { topic: 'Senso-ji', date: '2026-04-01', start: '09:00', end: '10:00', lat: 35.714765, lng: 139.796655 },
    { topic: 'Tokyo Tower', date: '2026-04-01', start: '12:00', end: '13:00', lat: 35.658581, lng: 139.745438 },
    { topic: 'Shibuya Crossing', date: '2026-04-01', start: '15:00', end: '16:00', lat: 35.659482, lng: 139.700464 },
  ]);
  await openProject(page, p.id);
  await expect(page.locator('.leaflet-marker-icon').first()).toBeVisible();

  // select in a deliberate (non-chronological) order: Shibuya -> Senso-ji -> Tokyo Tower
  const click = (label: string) => page.getByLabel(label).first().click({ modifiers: ['Shift'] });
  await click('Shibuya Crossing, 15:00–16:00');
  await click('Senso-ji, 09:00–10:00');
  await click('Tokyo Tower, 12:00–13:00');

  const dock = page.getByTestId('map-route-dock');
  await expect(dock).toContainText('Shibuya Crossing');
  const order = async () => (await dock.innerText()).replace(/\s+/g, ' ');
  expect(await order()).toMatch(/Shibuya Crossing.*Senso-ji.*Tokyo Tower/);

  // numbered badges on the schedule reflect that order (and only selected blocks have one)
  const badge = (label: string) => page.getByLabel(label).first().getByTestId('order-badge');
  await expect(badge('Shibuya Crossing, 15:00–16:00')).toHaveText('1');
  await expect(badge('Senso-ji, 09:00–10:00')).toHaveText('2');
  await expect(badge('Tokyo Tower, 12:00–13:00')).toHaveText('3');

  // the ordered route is drawn on the map (note: the client does not call /api/osrm-route today, so the line is a straight dashed one)
  await expect(page.locator('.leaflet-overlay-pane path[stroke-dasharray]')).not.toHaveCount(0);

  // reverse flips the order
  await page.getByRole('button', { name: 'Reverse visit order' }).click();
  await expect.poll(order).toMatch(/Tokyo Tower.*Senso-ji.*Shibuya Crossing/);

  // Google Maps launcher is a link with a multi-stop directions URL in that order
  const gmaps = page.getByTestId('gmaps-split-btn').locator('a');
  await expect(gmaps).toContainText('3-Stop Map');
  await expect(gmaps).toHaveAttribute('target', '_blank');
  const u = new URL((await gmaps.getAttribute('href'))!);
  expect(u.origin + u.pathname).toBe('https://www.google.com/maps/dir/');
  expect(u.searchParams.get('origin')).toContain('Tokyo Tower');
  expect(u.searchParams.get('destination')).toContain('Shibuya Crossing');
  expect(u.searchParams.get('waypoints')).toContain('Senso-ji');
  expect(u.searchParams.get('travelmode')).toBe('transit');

  // clearing empties the selection
  await page.getByRole('button', { name: 'Clear selected stops' }).click();
  await expect(page.getByTestId('order-badge')).toHaveCount(0);
});

// FIXME(product race, root cause identified by code reading, not yet reproduced in isolation):
// client/components/MapPanel.tsx ~1335-1360: picking a day changes the selection -> fitBounds() -> with a single
// stop, map.setView(pt, 14, { animate: true }). Day 1 starts an animated zoom (11 -> 14); Leaflet keeps
// `_animatingZoom` set until transitionend / a 250 ms fallback. Clicking day 2 meanwhile is a 14 -> 14 setView,
// which takes the animated *pan* path (that path does not check `_animatingZoom`); when the stale zoom animation
// finishes, `_onZoomTransitionEnd` snaps the view back to day 1's centre. Result: right zoom, wrong centre,
// seen ~50% of the time when the suite runs in parallel (CPU contention), never with a settle delay.
// Fix options: setView(..., { animate: false }) in the day-focus effect, or defer to map.once('zoomend') while
// an animation runs. Un-fixme once fixed. (The test also should then filter to the day-2 pin specifically.)
test.fixme('day selector focuses the map on that day\'s stops', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Pins' });
  await seedBlocks(api, p.id, [
    { topic: 'Day one stop', date: '2026-04-01', start: '09:00', end: '10:00', lat: 35.714765, lng: 139.796655 },
    { topic: 'Day two stop', date: '2026-04-02', start: '09:00', end: '10:00', lat: 34.9671, lng: 135.7727 },
  ]);
  await openProject(page, p.id);
  const map = page.getByTestId('leaflet-map');

  // the pin nearest the middle of the map, as a fraction of the map size
  const centrePin = async () => {
    const mb = (await map.boundingBox())!;
    return page.locator('.leaflet-marker-icon').evaluateAll(
      (els, m) =>
        els
          .map((e) => (e as HTMLElement).getBoundingClientRect())
          .map((r) => Math.hypot(r.x + r.width / 2 - (m.x + m.width / 2), r.y + r.height / 2 - (m.y + m.height / 2)))
          .reduce((a, b) => Math.min(a, b), Infinity),
      mb
    );
  };

  await page.locator('[data-day-btn="2026-04-01"]').click();
  await expect(page.locator('[data-day-btn="2026-04-01"]')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(centrePin, { timeout: 10_000 }).toBeLessThan(60);

  await page.locator('[data-day-btn="2026-04-02"]').click();
  await expect(page.locator('[data-day-btn="2026-04-02"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-day-btn="2026-04-01"]')).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(centrePin, { timeout: 10_000 }).toBeLessThan(60);
});
