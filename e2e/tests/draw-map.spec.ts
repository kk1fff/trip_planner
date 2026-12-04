import { test, expect, openProject, readSessionId, connectMcp, seedBlocks } from './fixtures';

test('freehand drawing on the map is synced so the MCP agent sees strokes and a map image', async ({ page, api }, testInfo) => {
  const p = await api.createProject({ name: 'Draw' });
  await seedBlocks(api, p.id, [{ topic: 'Senso-ji', date: '2026-04-01', start: '10:00', end: '11:00', lat: 35.714765, lng: 139.796655 }]);
  await openProject(page, p.id);
  const mcp = await connectMcp({ sessionId: await readSessionId(page) });
  try {
    expect((await mcp.call('get_active_context')).mapSnapshot.drawingCount).toBe(0);

    await page.getByTestId('map-draw-toggle-btn').click();
    await expect(page.getByTestId('map-draw-toolbox')).toBeVisible();
    await page.getByRole('button', { name: 'Draw color Blue' }).click();
    await expect(page.getByTestId('map-draw-btn')).toHaveAttribute('aria-pressed', 'true'); // opening the toolbox activates drawing

    const overlay = page.getByTestId('map-draw-overlay');
    const box = (await overlay.boundingBox())!;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const upload = page.waitForResponse((r) => r.url().includes('/session/map-snapshot') && r.request().method() === 'POST' && r.ok());
    await page.mouse.move(cx - 80, cy);
    await page.mouse.down();
    for (let i = 0; i <= 24; i++) {
      const a = (i / 24) * Math.PI * 2;
      await page.mouse.move(cx + Math.cos(a) * 80, cy + Math.sin(a) * 60);
    }
    await page.mouse.up();
    await upload;

    await expect.poll(async () => (await mcp.call('get_active_context')).mapSnapshot.drawingCount, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
    const ctx = await mcp.call('get_active_context');
    expect(ctx.mapSnapshot.available).toBe(true);
    expect(ctx.mapSnapshot.bounds.north).toBeGreaterThan(ctx.mapSnapshot.bounds.south);

    const snap = await mcp.raw('get_map_snapshot');
    const image = snap.content.find((c) => c.type === 'image');
    expect(image, 'map image returned to the agent').toBeTruthy();
    expect(image!.mimeType).toBe('image/jpeg');
    const bytes = Buffer.from(image!.data!, 'base64');
    expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]); // JPEG magic
    expect(bytes.length).toBeGreaterThan(1000);
    await testInfo.attach('map-snapshot-seen-by-agent', { body: bytes, contentType: 'image/jpeg' });
    const meta = JSON.parse(snap.content.find((c) => c.type === 'text')!.text!);
    expect(JSON.stringify(meta)).toContain('#2563eb'); // the blue stroke's colour reaches the agent

    // clearing removes the strokes server-side too
    await page.getByTestId('map-clear-draw-btn').click();
    await expect.poll(async () => (await mcp.call('get_active_context')).mapSnapshot.drawingCount, { timeout: 10_000 }).toBe(0);
  } finally {
    await mcp.close();
  }
});
