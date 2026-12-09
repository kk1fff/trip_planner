import { test, expect, openProject, seedBlocks } from './fixtures';

test('ordered multi-select: numbered badges, route line, reverse, clear, and the Google Maps launcher', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Route' });
  await seedBlocks(api, p.id, [
    { topic: 'Senso-ji', date: '2026-04-01', start: '09:00', end: '10:00', lat: 35.714765, lng: 139.796655, location: 'Senso-ji Temple', address: '2-3-1 Asakusa' },
    { topic: 'Tokyo Tower', date: '2026-04-01', start: '12:00', end: '13:00', lat: 35.658581, lng: 139.745438, location: 'Tokyo Tower', address: '4-2-8 Shibakoen' },
    { topic: 'Shibuya Crossing', date: '2026-04-01', start: '15:00', end: '16:00', lat: 35.659482, lng: 139.700464, location: 'Shibuya Scramble', address: '2-2-1 Dogenzaka' },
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
  await expect.poll(order).toMatch(/Shibuya Crossing.*Senso-ji.*Tokyo Tower/);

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
  expect(u.searchParams.get('origin')).toBe('Tokyo Tower, 4-2-8 Shibakoen');
  expect(u.searchParams.get('destination')).toBe('Shibuya Scramble, 2-2-1 Dogenzaka'); // place + address, not the title
  expect(u.searchParams.get('waypoints')).toBe('Senso-ji Temple, 2-3-1 Asakusa');
  expect(u.searchParams.get('travelmode')).toBe('transit');

  // clearing empties the selection
  await page.getByRole('button', { name: 'Clear selected stops' }).click();
  await expect(page.getByTestId('order-badge')).toHaveCount(0);
});

// Regression test: clicking day 2 while day 1's animated zoom was still running used to leave the map at the
// right zoom but centred on day 1 (Leaflet's stale zoom transitionend overwrote the pan; fixed by deferring
// view changes with whenZoomIdle in MapPanel). Day 2 is clicked right after day 1 on purpose, without waiting
// for the map to settle.
test('day selector focuses the map on that day\'s stops', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Pins' });
  await seedBlocks(api, p.id, [
    { topic: 'Day one stop', date: '2026-04-01', start: '09:00', end: '10:00', lat: 35.714765, lng: 139.796655 },
    { topic: 'Day two stop', date: '2026-04-02', start: '09:00', end: '10:00', lat: 34.9671, lng: 135.7727 },
  ]);
  await openProject(page, p.id);
  const map = page.getByTestId('leaflet-map');

  // Is the pin nearest the middle of the map the day-2 (Kyoto) one? Kyoto lies WEST of Tokyo, so the pin at
  // the centre must be the westernmost pin; if the map were wrongly centred on day 1 the centre pin would be
  // Tokyo and Kyoto would sit to its west instead.
  const centreState = async () => {
    const mb = (await map.boundingBox())!;
    return page.locator('.leaflet-marker-icon').evaluateAll((els, m) => {
      const pins = els.map((e) => {
        const r = (e as HTMLElement).getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      const cx = m.x + m.width / 2;
      const cy = m.y + m.height / 2;
      const dist = (p: { x: number; y: number }) => Math.hypot(p.x - cx, p.y - cy);
      const centre = [...pins].sort((a, b) => dist(a) - dist(b))[0];
      return { pins: pins.length, centreDist: centre ? dist(centre) : Infinity, centreIsWesternmost: pins.every((p) => p.x >= centre.x) };
    }, mb);
  };

  await page.locator('[data-day-btn="2026-04-01"]').click();
  await expect(page.locator('[data-day-btn="2026-04-01"]')).toHaveAttribute('aria-pressed', 'true');
  // deliberately NOT waiting for the map to settle: day 2 is picked while day 1's zoom animation runs
  await page.locator('[data-day-btn="2026-04-02"]').click();
  await expect(page.locator('[data-day-btn="2026-04-02"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-day-btn="2026-04-01"]')).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(centreState, { timeout: 10_000 }).toMatchObject({ pins: 2, centreIsWesternmost: true });
  await expect.poll(async () => (await centreState()).centreDist, { timeout: 10_000 }).toBeLessThan(60);
});
