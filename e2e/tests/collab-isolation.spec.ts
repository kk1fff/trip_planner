import { request as pwRequest } from '@playwright/test';
import { test, expect, openProject, seedBlocks, newIsolatedContext } from './fixtures';

test('two browsers on one project see each other live but keep independent session views', async ({ browser, api }) => {
  const p = await api.createProject({ name: 'Shared trip' });
  await seedBlocks(api, p.id, [{ topic: 'Tea', date: '2026-04-01', start: '15:00', end: '16:00' }]);

  // separate browser profiles => separate cookies => separate sessions
  const a = await newIsolatedContext(browser);
  const b = await newIsolatedContext(browser);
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
    await a.done();
    await b.done();
  }
});

test('a project is only reachable with its own id and cookie; deleting it ejects open browsers', async ({ page, browser, api }) => {
  const baseURL = process.env.BASE_URL ?? 'http://web:3001';
  const mine = await api.createProject({ name: 'Mine' });
  const other = await api.createProject({ name: 'Other' });
  await openProject(page, mine.id);

  // A cookie-less client, so only the headers we send reach the server.
  const http = await pwRequest.newContext({ baseURL });
  try {
    const cookies = await page.context().cookies();
    const mineCookie = cookies.find((c) => c.name === `tc_s_${mine.id}`)!;
    const token = mineCookie.value;

    // control: the real cookie works on its own project...
    expect((await http.get(`/api/projects/${mine.id}/snapshot`, { headers: { Cookie: `tc_s_${mine.id}=${token}` } })).status()).toBe(200);
    // ...no cookie at all is refused...
    expect((await http.get(`/api/projects/${mine.id}/snapshot`)).status()).toBe(401);
    // ...a tampered signature is refused...
    const tampered = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    expect((await http.get(`/api/projects/${mine.id}/snapshot`, { headers: { Cookie: `tc_s_${mine.id}=${tampered}` } })).status()).toBe(401);
    // ...and the very same valid token replayed against another project is refused (HMAC is bound to the project)
    expect((await http.get(`/api/projects/${other.id}/snapshot`, { headers: { Cookie: `tc_s_${other.id}=${token}` } })).status()).toBe(401);
  } finally {
    await http.dispose();
  }

  // deleting the project from the UI removes it for everyone
  const second = await newIsolatedContext(browser);
  try {
    await openProject(second.page, mine.id);
    await page.getByTestId('project-settings-btn').click();
    await page.getByTestId('delete-project-btn').click();
    await page.getByTestId('confirm-delete-project-btn').click();

    expect((await page.request.get(`/api/projects/${mine.id}`)).status()).toBe(404);
    // the other open browser is told live and sees an explicit "deleted" screen instead of a ghost project
    await expect(second.page.getByText('This project was deleted.')).toBeVisible({ timeout: 10_000 });
    await expect(second.page.getByRole('button', { name: 'All projects' })).toBeVisible();
    await expect(second.page.getByTestId('schedule-grid-body')).toHaveCount(0);
  } finally {
    await second.done();
  }
});
