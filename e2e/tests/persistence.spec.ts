import fs from 'node:fs';
import { test, expect, openProject, seedBlocks, readSessionId, connectMcp } from './fixtures';

// Phase "before": write state. run.sh then restarts the `web` container (same data volume).
// Phase "after": the same browser profile must still see everything, with the same session.
const STATE = '/work/out/persist.json';
const STORAGE = '/work/out/persist-storage.json';
const phase = process.env.E2E_PHASE;

test('before restart: create a project, blocks, an MCP edit and a checkpoint', async ({ page, api }) => {
  test.skip(phase !== 'before');
  const p = await api.createProject({ name: 'Survives restarts' });
  await seedBlocks(api, p.id, [{ topic: 'Temple', date: '2026-04-01', start: '10:00', end: '11:00', lat: 35.7, lng: 139.8, notes: 'remember me' }]);
  await openProject(page, p.id);
  const sessionId = await readSessionId(page);
  const mcp = await connectMcp({ sessionId });
  await mcp.call('create_block', { date: '2026-04-01', startTime: '13:00', endTime: '14:00', topic: 'Agent lunch' });
  await mcp.close();
  await expect(page.getByLabel('Agent lunch, 13:00–14:00').first()).toBeVisible();
  await api.post(`/api/projects/${p.id}/checkpoints`, { checkpointName: 'Before restart' });
  const versions = await api.get(`/api/projects/${p.id}/versions`);

  await page.context().storageState({ path: STORAGE });
  fs.writeFileSync(STATE, JSON.stringify({ projectId: p.id, sessionId, versionCount: versions.length }));
});

test('after restart: data, version history, session cookie and MCP scope all survive', async ({ browser, api }) => {
  test.skip(phase !== 'after');
  const { projectId, sessionId, versionCount } = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  const ctx = await browser.newContext({ baseURL: process.env.BASE_URL ?? 'http://web:3001', storageState: STORAGE, viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  try {
    await page.route((u) => u.origin !== (process.env.BASE_URL ?? 'http://web:3001'), (r) => r.abort());
    await openProject(page, projectId);
    await expect(page.getByLabel('Temple, 10:00–11:00').first()).toBeVisible();
    await expect(page.getByLabel('Agent lunch, 13:00–14:00').first()).toBeVisible();

    // same signed cookie still maps to the same session (secret + DB both persisted)
    expect(await readSessionId(page)).toBe(sessionId);

    // history, including the named checkpoint, is intact
    const versions = await api.get(`/api/projects/${projectId}/versions`);
    expect(versions.length).toBe(versionCount);
    expect((await api.get(`/api/projects/${projectId}/versions?checkpointsOnly=true`))[0].checkpointName).toBe('Before restart');

    // the old session id still works for MCP and sees the notes
    const mcp = await connectMcp({ sessionId });
    try {
      const plan = await mcp.call('get_project_plan');
      expect(JSON.stringify(plan)).toContain('remember me');
    } finally {
      await mcp.close();
    }
  } finally {
    await ctx.close();
  }
});
