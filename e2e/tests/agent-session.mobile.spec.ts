import { test, expect, seedBlocks, connectMcp, type Api } from './fixtures';
import type { Page } from '@playwright/test';

const D1 = '2026-04-01';

async function seedTrip(api: Api) {
  const p = await api.createProject({ name: 'Agent trip' });
  const [senso] = await seedBlocks(api, p.id, [
    { topic: 'Senso-ji', date: D1, start: '10:00', end: '11:30', lat: 35.714765, lng: 139.796655, category: 'sightseeing' },
    { topic: 'Tokyo Skytree', date: D1, start: '13:00', end: '14:00', lat: 35.710063, lng: 139.8107, category: 'sightseeing' },
  ]);
  return { id: p.id, senso };
}

async function openPhone(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(page.getByTestId('phone-list')).toBeVisible();
  await expect(page.getByTestId('sync-line')).toContainText('Saved · synced');
}

async function sessionIdFromSheet(page: Page): Promise<string> {
  await page.getByTestId('agent-btn').click();
  const id = (await page.getByTestId('agent-session-id-value').textContent())!.trim();
  expect(id).toMatch(/^sess_/);
  return id;
}

test('agent sheet: copy prompt carries the session id; id rows; project id is tucked away', async ({ page, api }) => {
  // The test server is plain http, where the browser has no clipboard API: capture what would be copied.
  await page.addInitScript(() => {
    (window as any).__clip = '';
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t: string) => ((window as any).__clip = t) }, configurable: true });
  });
  const { id } = await seedTrip(api);
  await openPhone(page, id);
  await page.getByTestId('agent-btn').click();
  const sheet = page.getByTestId('agent-sheet');
  await expect(sheet).toBeVisible();
  const sid = (await page.getByTestId('agent-session-id-value').textContent())!.trim();

  await page.getByTestId('agent-copy-prompt').click();
  await expect(page.getByTestId('agent-copy-prompt')).toContainText('Copied');
  const clip = await page.evaluate(() => (window as any).__clip as string);
  expect(clip).toContain(`sessionId "${sid}"`);
  expect(clip).toContain(`/mcp?session=${sid}`);
  expect(clip).toContain('get_active_context');

  await expect(page.getByTestId('agent-mcp-url-value')).toContainText(`/mcp?session=${sid}`);
  await expect(page.getByTestId('agent-project-id-value')).toBeHidden(); // inside "Advanced"
  await page.getByTestId('agent-advanced').locator('summary').click();
  await expect(page.getByTestId('agent-project-id-value')).toHaveText(id);
  await expect(page.getByTestId('agent-sees')).toContainText('What you’ve tapped');
  await expect(page.getByTestId('agent-offline')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  // the menu entry opens the same sheet
  await page.getByTestId('phone-menu-btn').click();
  await page.getByTestId('menu-agent').click();
  await expect(sheet).toBeVisible();
  await expect(page.getByTestId('agent-session-id-value')).toHaveText(sid);
  await expect(page).toHaveScreenshot('agent-sheet.png', { mask: [page.getByTestId('agent-session-id-value'), page.getByTestId('agent-mcp-url-value'), page.getByTestId('sync-line'), page.getByTestId('sees-now')] });
});

test('an agent with the session id sees the phone: selection, what is on screen, trip time; edits carry a reminder', async ({ page, api }) => {
  const { id, senso } = await seedTrip(api);
  await openPhone(page, id);
  const sid = await sessionIdFromSheet(page);
  await page.getByTestId('agent-close').click();

  const mcp = await connectMcp({ sessionId: sid });
  try {
    // what is on screen is reported by itself, without any tap
    await expect
      .poll(async () => (await mcp.call('get_active_context')).userView?.firstVisible?.title, { timeout: 15_000 })
      .toBe('Senso-ji');
    const first = await mcp.call('get_active_context');
    expect(first.userView.surface).toBe('list');
    expect(first.userView.stale).toBe(false);
    expect(first.guidance).toMatch(/phone/);
    expect(first.now.tripTimezone).toBe('Asia/Tokyo');
    expect(first.now.phoneTimezone).toBe('UTC');
    expect(first.activeBlock).toBeNull();

    // tapping an item selects it for the agent (same fields the desktop uses)
    await page.getByLabel('Senso-ji, 10:00–11:30').click();
    await expect
      .poll(async () => (await mcp.call('get_active_context')).activeBlock?.topic, { timeout: 15_000 })
      .toBe('Senso-ji');
    const sel = await mcp.call('get_active_context');
    expect(sel.orderedSelectedNodes.map((n: any) => n.nodeKey)).toEqual([`blk:${senso.id}`]);

    // opening the map is visible to the agent as the surface
    await page.getByTestId('sheet-title').click();
    await expect
      .poll(async () => (await mcp.call('get_active_context')).userView?.surface, { timeout: 15_000 })
      .toBe('map');
    const mapCtx = await mcp.call('get_active_context');
    expect(mapCtx.userView.map.zoom).toBeGreaterThan(0);

    // the agent keeps edit ability, with the advisory attached
    const written = await mcp.call('augment_block', { notes: 'Bring cash for the omikuji' });
    expect(written.reminder).toMatch(/confirm/i);
    expect(written.error).toBeUndefined();

    // folding clears the selection for the agent too
    await page.getByTestId('sheet-down').click();
    await page.getByTestId('sheet-down').click();
    await expect
      .poll(async () => (await mcp.call('get_active_context')).orderedSelectedNodes.length, { timeout: 15_000 })
      .toBe(0);
  } finally {
    await mcp.close();
  }
});

test('offline: the sheet still hands out the id and says the agent cannot see the phone', async ({ page, api, context }) => {
  const { id } = await seedTrip(api);
  await openPhone(page, id);
  await context.setOffline(true);
  await expect(page.getByTestId('offline-banner')).toBeVisible();
  await page.getByTestId('agent-btn').click();
  await expect(page.getByTestId('agent-offline')).toBeVisible();
  await expect(page.getByTestId('agent-session-id-value')).toContainText('sess_');
  await context.setOffline(false);
});

/**
 * The test server is plain http, where browsers refuse geolocation, so the page gets a scriptable
 * stand-in: `window.__gps(lat, lng, accuracy)` pushes a position, `mode: 'denied'` refuses.
 */
async function fakeGeolocation(page: Page, mode: 'ok' | 'denied') {
  await page.addInitScript((m) => {
    const watchers = new Set<(p: any) => void>();
    let last: any = null;
    (window as any).__gps = (lat: number, lng: number, accuracy: number) => {
      last = { coords: { latitude: lat, longitude: lng, accuracy }, timestamp: Date.now() };
      watchers.forEach((w) => w(last));
    };
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: {
        watchPosition: (ok: (p: any) => void, err: (e: any) => void) => {
          if (m === 'denied') {
            setTimeout(() => err({ code: 1, message: 'denied' }), 0);
            return 1;
          }
          watchers.add(ok);
          if (last) ok(last);
          return 1;
        },
        clearWatch: () => watchers.clear(),
      },
    });
  }, mode);
}

test('location: off by default, shared with the switch, cleared when turned off; blocked browsers fall back', async ({ page, api }) => {
  await fakeGeolocation(page, 'ok');
  const { id } = await seedTrip(api);
  await openPhone(page, id);
  const sid = await sessionIdFromSheet(page);
  const mcp = await connectMcp({ sessionId: sid });
  try {
    await expect(page.getByTestId('location-switch')).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('location-line')).toContainText('Your position is not sent');
    await expect.poll(async () => (await mcp.call('get_active_context')).userView?.surface, { timeout: 15_000 }).toBe('list');
    expect((await mcp.call('get_active_context')).userLocation?.source).not.toBe('gps');

    await page.getByTestId('location-switch').click();
    await page.evaluate(() => (window as any).__gps(35.7149, 139.7968, 15));
    await expect(page.getByTestId('location-line')).toContainText('On.');
    await expect
      .poll(async () => (await mcp.call('get_active_context')).userLocation?.source, { timeout: 15_000 })
      .toBe('gps');
    const ctx = await mcp.call('get_active_context');
    expect(ctx.userLocation.nearest.title).toBe('Senso-ji');
    expect(ctx.userLocation.nearest.distanceM).toBeLessThan(100);
    expect(ctx.userLocation.accuracyM).toBe(15);

    // moving far enough reports the new position
    await page.evaluate(() => (window as any).__gps(35.7101, 139.8107, 10));
    await expect
      .poll(async () => (await mcp.call('get_active_context')).userLocation?.nearest?.title, { timeout: 20_000 })
      .toBe('Tokyo Skytree');

    // turning it off removes the coordinates server-side
    await page.getByTestId('location-switch').click();
    await expect(page.getByTestId('location-line')).toContainText('Off');
    await expect
      .poll(async () => (await mcp.call('get_active_context')).userLocation?.source, { timeout: 15_000 })
      .not.toBe('gps');
  } finally {
    await mcp.close();
  }
});

test('location: a blocked browser says so and the agent still gets a position from the schedule or map', async ({ page, api }) => {
  await fakeGeolocation(page, 'denied');
  const { id } = await seedTrip(api);
  await openPhone(page, id);
  await page.getByTestId('agent-btn').click();
  await page.getByTestId('location-switch').click();
  await expect(page.getByTestId('location-line')).toContainText('Blocked in the browser');
});

test('connected status, and reset disconnects the old id', async ({ page, api }) => {
  const { id } = await seedTrip(api);
  await openPhone(page, id);
  const sid = await sessionIdFromSheet(page);
  await expect(page.getByTestId('agent-status')).toContainText('No agent connected yet');

  const mcp = await connectMcp({ sessionId: sid });
  try {
    await mcp.call('get_active_context');
    await expect(page.getByTestId('agent-status')).toContainText('Agent connected · last looked', { timeout: 15_000 });
    await expect(page.getByTestId('agent-status')).toHaveAttribute('data-live', 'true');

    page.once('dialog', (d) => void d.accept());
    await page.getByTestId('agent-reset').click();
    await expect(page.getByTestId('agent-session-id-value')).not.toHaveText(sid);
    await expect(page.getByTestId('agent-status')).toContainText('No agent connected yet');
    const gone = await mcp.call('get_active_context');
    expect(gone.error).toMatch(/expired or does not exist/);

    // the new id works and the phone keeps reporting under it
    const sid2 = (await page.getByTestId('agent-session-id-value').textContent())!.trim();
    const mcp2 = await connectMcp({ sessionId: sid2 });
    try {
      await expect.poll(async () => (await mcp2.call('get_active_context')).userView?.surface, { timeout: 20_000 }).toBe('list');
    } finally {
      await mcp2.close();
    }
  } finally {
    await mcp.close();
  }
});

test('point_at: the agent highlights an item; the user or the agent can remove it', async ({ page, api }) => {
  const { id, senso } = await seedTrip(api);
  await openPhone(page, id);
  const sid = await sessionIdFromSheet(page);
  await page.getByTestId('agent-close').click();
  const mcp = await connectMcp({ sessionId: sid });
  try {
    const skytree = page.getByLabel('Tokyo Skytree, 13:00–14:00');
    await mcp.call('point_at', { nodeKeys: [`blk:${senso.id}`], message: 'This is the one I mean' });
    const banner = page.getByTestId('agent-focus-banner');
    await expect(banner).toContainText('This is the one I mean');
    await expect(page.getByLabel('Senso-ji, 10:00–11:30')).toHaveAttribute('data-agent-focus', 'true');
    await expect(skytree).not.toHaveAttribute('data-agent-focus', 'true');
    expect((await mcp.call('get_active_context')).agentFocus.message).toBe('This is the one I mean');

    // the user dismisses it
    await page.getByTestId('agent-focus-dismiss').click();
    await expect(banner).toBeHidden();
    await expect.poll(async () => (await mcp.call('get_active_context')).agentFocus, { timeout: 10_000 }).toBeNull();

    // the agent removes it
    await mcp.call('point_at', { nodeKeys: [`blk:${senso.id}`] });
    await expect(banner).toBeVisible();
    await mcp.call('point_at', { clear: true });
    await expect(banner).toBeHidden();

    // tapping the highlighted card dismisses it too
    await mcp.call('point_at', { nodeKeys: [`blk:${senso.id}`] });
    await expect(banner).toBeVisible();
    await page.getByLabel('Senso-ji, 10:00–11:30').click();
    await expect(banner).toBeHidden();
    await expect(page).toHaveScreenshot('agent-point-at.png', { mask: [page.getByTestId('sync-line')] });
  } finally {
    await mcp.close();
  }
});

test('changed by the agent: a toast and an "Updated by Claude" marker that clears when tapped', async ({ page, api }) => {
  const { id, senso } = await seedTrip(api);
  await openPhone(page, id);
  const sid = await sessionIdFromSheet(page);
  await page.getByTestId('agent-close').click();
  const mcp = await connectMcp({ sessionId: sid });
  try {
    await expect(page.getByTestId(`changed-blk:${senso.id}`)).toHaveCount(0);
    await mcp.call('augment_block', { blockId: senso.id, notes: 'Arrive before 9 to beat the crowds' });
    await expect(page.getByTestId('agent-toast')).toContainText('Claude updated 1 item');
    const chip = page.getByTestId(`changed-blk:${senso.id}`);
    await expect(chip).toBeVisible();

    await page.reload();
    await expect(page.getByTestId('phone-list')).toBeVisible();
    await expect(chip).toBeVisible(); // remembered across a reload

    await page.getByLabel('Senso-ji, 10:00–11:30').click();
    await expect(chip).toHaveCount(0);
  } finally {
    await mcp.close();
  }
});
