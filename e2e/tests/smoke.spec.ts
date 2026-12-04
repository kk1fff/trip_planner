import { test, expect, jst } from './fixtures';

test('landing page creates a project and opens the empty schedule', async ({ page, context }) => {
  await page.goto('/');
  await expect(page.getByTestId('landing-new-project')).toBeVisible();
  await expect(page).toHaveScreenshot('landing.png');


  await page.getByTestId('landing-new-project').click();
  await page.waitForURL(/\/p\/[0-9a-f-]{36}$/);
  const projectId = page.url().split('/p/')[1];

  // schedule + map render
  await expect(page.getByTestId('schedule-grid-body')).toBeVisible();
  await expect(page.getByTestId('right-map-pane')).toBeVisible();
  await expect(page.getByTestId('leaflet-map')).toBeVisible();
  await expect(page.locator('.leaflet-tile-loaded').first()).toBeVisible();

  // the browser got a signed, HttpOnly, path-scoped session cookie; the id is not in the URL
  const cookies = await context.cookies();
  const session = cookies.find((c) => c.name === `tc_s_${projectId}`);
  expect(session, 'session cookie').toBeTruthy();
  expect(session!.httpOnly).toBe(true);
  expect(session!.path).toBe('/api');
  expect(page.url()).not.toContain('sess_');

  // the session id shown in the header is what MCP agents use
  await page.getByTestId('mcp-menu-btn').click();
  await expect(page.getByTestId('session-key-value')).toContainText(/^sess_[0-9a-f]{32}$/);
});

test('health endpoint and unknown project', async ({ request, page }) => {
  expect((await request.get('/api/health')).ok()).toBeTruthy();
  expect((await request.get('/api/projects/does-not-exist')).status()).toBe(404);
  await page.goto('/p/00000000-0000-4000-8000-000000000000');
  await expect(page.getByTestId('schedule-grid-body')).toHaveCount(0);
});

test('a seeded project renders deterministically (fixed dates, timezone and blocks)', async ({ page, api }) => {
  const project = await api.createProject({ name: 'Seeded Tokyo Trip' });
  await api.post(`/api/projects/${project.id}/blocks`, {
    startUtc: jst('2026-04-01', '10:00'),
    endUtc: jst('2026-04-01', '12:00'),
    topic: 'Senso-ji',
    location: 'Asakusa',
    lat: 35.714765,
    lng: 139.796655,
    category: 'sightseeing',
  });

  await page.goto(`/p/${project.id}`);
  const grid = page.getByTestId('schedule-grid-body');
  await expect(grid).toBeVisible();
  await expect(grid).toContainText('Senso-ji');
  await expect(page.locator('.leaflet-tile-loaded').first()).toBeVisible();
  await expect(page.getByText('2026-04-01 · 1 stops')).toBeVisible();
  await expect(page.locator('.leaflet-tile-loading')).toHaveCount(0);
  await expect(page).toHaveScreenshot('seeded-project.png', { mask: [page.getByTestId('mcp-menu-btn')] });
});
