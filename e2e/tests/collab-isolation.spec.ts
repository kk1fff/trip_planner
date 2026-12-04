import { test, expect, openProject, seedBlocks } from './fixtures';

test('two browsers on one project see each other live but keep independent session views', async ({ browser, api }) => {
  const p = await api.createProject({ name: 'Shared trip' });
  await seedBlocks(api, p.id, [{ topic: 'Tea', date: '2026-04-01', start: '15:00', end: '16:00' }]);

  // fresh contexts => separate cookies => separate sessions (the fixture's page isolation is reused via newPage hooks below)
  const mk = async () => {
    const ctx = await browser.newContext({ baseURL: process.env.BASE_URL ?? 'http://web:3001', viewport: { width: 1440, height: 900 }, timezoneId: 'UTC', locale: 'en-US' });
    const page = await ctx.newPage();
    await page.route((u) => u.origin !== new URL(page.url() === 'about:blank' ? (process.env.BASE_URL ?? 'http://web:3001') : page.url()).origin, (r) => r.abort());
    return { ctx, page };
  };
  const a = await mk();
  const b = await mk();
  try {
    await openProject(a.page, p.id);
    await openProject(b.page, p.id);

    // distinct sessions
    const sess = async (page: typeof a.page) => (await page.context().cookies()).find((c) => c.name === `tc_s_${p.id}`)!.value;
    expect(await sess(a.page)).not.toBe(await sess(b.page));

    // A's timezone choice does not leak into B
    await a.page.locator('select:has(option[value="America/New_York"])').first().selectOption('Europe/Paris');
    await expect(a.page.getByLabel('Tea, 08:00–09:00')).toHaveCount(1);
    await expect(b.page.getByLabel('Tea, 15:00–16:00')).toHaveCount(1);

    // A edits through the REST API -> B sees it live without reloading
    await seedBlocks(api, p.id, [{ topic: 'Dinner', date: '2026-04-01', start: '19:00', end: '20:00' }]);
    await expect(b.page.getByLabel('Dinner, 19:00–20:00').first()).toBeVisible();
    await expect(a.page.getByLabel('Dinner, 12:00–13:00').first()).toBeVisible(); // 19:00 JST = 12:00 CEST

    // B's selection does not change A's selection
    await b.page.getByLabel('Tea, 15:00–16:00').first().click({ modifiers: ['Shift'] });
    await expect(b.page.getByTestId('map-route-dock')).toContainText('Tea');
    await expect(a.page.getByTestId('map-route-dock')).not.toContainText('Tea');
  } finally {
    await a.ctx.close();
    await b.ctx.close();
  }
});

test('a project is only reachable with its own id and cookie; deleting it ejects open browsers', async ({ page, browser, api, request }) => {
  const mine = await api.createProject({ name: 'Mine' });
  const other = await api.createProject({ name: 'Other' });
  await seedBlocks(api, other.id, [{ topic: 'Secret plan', date: '2026-04-01', start: '10:00', end: '11:00' }]);
  await openProject(page, mine.id);

  // my cookie is bound to my project: replaying it on the other project's snapshot is refused
  const cookies = await page.context().cookies();
  const mineCookie = cookies.find((c) => c.name === `tc_s_${mine.id}`)!;
  const replay = await request.get(`/api/projects/${other.id}/snapshot`, { headers: { Cookie: `tc_s_${other.id}=${mineCookie.value}` } });
  expect(replay.status()).toBe(401);
  await expect(page.getByText('Secret plan')).toHaveCount(0);

  // deleting the project from the UI removes it for everyone
  const ctx2 = await browser.newContext({ baseURL: process.env.BASE_URL ?? 'http://web:3001' });
  const page2 = await ctx2.newPage();
  try {
    await page2.route((u) => u.origin !== (process.env.BASE_URL ?? 'http://web:3001'), (r) => r.abort());
    await openProject(page2, mine.id);

    await page.getByTestId('project-settings-btn').click();
    await page.getByTestId('delete-project-btn').click();
    await page.getByTestId('confirm-delete-project-btn').click();

    expect((await request.get(`/api/projects/${mine.id}`)).status()).toBe(404);
    // the other open browser is told live (it must not keep editing a ghost project)
    await expect(page2.getByTestId('schedule-grid-body')).toHaveCount(0, { timeout: 10_000 });
  } finally {
    await ctx2.close();
  }
});
