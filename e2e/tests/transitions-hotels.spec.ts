import { test, expect, openProject, seedBlocks } from './fixtures';

test('transition blocks resolve endpoints from neighbours; day hotels shade the grid outside their hours', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Transit' });
  await page.request.put(`/api/projects/${p.id}/hotels`, { data: { slot: 'start', localDate: '2026-04-01', localTimezone: 'Asia/Tokyo', localTime: '08:00', name: 'Hotel Gracery', lat: 35.695, lng: 139.701 } });
  await page.request.put(`/api/projects/${p.id}/hotels`, { data: { slot: 'end', localDate: '2026-04-01', localTimezone: 'Asia/Tokyo', localTime: '21:00', name: 'Hotel Gracery', lat: 35.695, lng: 139.701 } });
  await seedBlocks(api, p.id, [
    { topic: 'Senso-ji', date: '2026-04-01', start: '09:30', end: '11:00', lat: 35.714765, lng: 139.796655 },
    { topic: 'Metro to Shibuya', date: '2026-04-01', start: '11:00', end: '12:00', kind: 'transition', travelMode: 'transit', durationText: '35 min', costEstimate: '¥210', notes: 'Ginza line' },
    { topic: 'Shibuya Crossing', date: '2026-04-01', start: '12:00', end: '13:00', lat: 35.659482, lng: 139.700464 },
  ]);
  await openProject(page, p.id);

  const startShade = page.getByTestId('hotel-shade-start-2026-04-01');
  const endShade = page.getByTestId('hotel-shade-end-2026-04-01');
  await startShade.scrollIntoViewIfNeeded();
  await expect(startShade).toBeVisible();
  await expect(startShade).toHaveAttribute('title', 'Hotel time until 08:00');
  const startH = (await startShade.boundingBox())!.height; // 00:00-08:00 => 8h
  await endShade.scrollIntoViewIfNeeded();
  await expect(endShade).toBeVisible();
  await expect(endShade).toHaveAttribute('title', 'Hotel time from 21:00');
  const endH = (await endShade.boundingBox())!.height; // 21:00-24:00 => 3h
  expect(endH / startH).toBeCloseTo(3 / 8, 1);
  await page.getByTestId('schedule-scroll-container').evaluate((el) => (el.scrollTop = 0));
  await expect(page.getByLabel('Metro to Shibuya, 11:00–12:00').first()).toBeVisible();

  // open the transition: from/to come from the neighbouring activity blocks
  await page.getByLabel('Metro to Shibuya, 11:00–12:00').first().click();
  await page.getByRole('button', { name: /^Edit Transition Block/ }).click();
  const editor = page.getByTestId('editor-overlay');
  await expect(editor).toContainText('Senso-ji');
  await expect(editor).toContainText('Shibuya Crossing');
  await expect(editor.getByPlaceholder('24 min')).toHaveValue('35 min');
  await expect(editor.getByPlaceholder('¥220')).toHaveValue('¥210');

  await expect(page).toHaveScreenshot('transit-day.png', { mask: [page.getByTestId('mcp-menu-btn'), page.locator('.leaflet-marker-pane')] });
});

test('hotel timezone policy popover toggles follow-tz / pin-local for the session', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Policy' });
  await openProject(page, p.id);
  await page.getByTestId('hotel-policy-gear-btn').click();
  const pop = page.getByTestId('hotel-policy-popover');
  await expect(pop).toBeVisible();
  const pin = pop.getByRole('button', { name: /Pin to Dest/ });
  const follow = pop.getByRole('button', { name: /Shift with TZ/ });
  await expect(follow).toHaveClass(/border-blue-500/); // default policy
  await pin.click();
  await expect(page.getByText('Hotels pinned to destination date')).toBeVisible();
  await page.getByTestId('hotel-policy-gear-btn').click();
  await expect(page.getByTestId('hotel-policy-popover').getByRole('button', { name: /Pin to Dest/ })).toHaveClass(/border-blue-500/);
  await expect(page.getByTestId('hotel-policy-popover').getByRole('button', { name: /Shift with TZ/ })).not.toHaveClass(/border-blue-500/);
});
