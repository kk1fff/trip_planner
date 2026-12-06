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
