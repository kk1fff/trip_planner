import { test, expect, openProject, seedBlocks, jst } from './fixtures';
import type { Page } from '@playwright/test';

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 4, from.y + 4, { steps: 3 }); // cross the drag threshold
  await page.mouse.move(to.x, to.y, { steps: 12 });
}

test('dragging a block to another day and time reschedules it (pills preview, API persists)', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Drag' });
  const [blk] = await seedBlocks(api, p.id, [{ topic: 'Temple', date: '2026-04-01', start: '10:00', end: '11:00' }]);
  await openProject(page, p.id);

  const seg = page.getByLabel('Temple, 10:00–11:00').first();
  const box = (await seg.boundingBox())!;
  const day2 = (await page.getByText('Thu, Apr 2').boundingBox())!;
  const colShift = day2.x - (await page.getByText('Wed, Apr 1').boundingBox())!.x;
  const hourPx = box.height; // a one-hour block is exactly one hour tall

  // grab the body of the block, move one column right and +3h
  await drag(page, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, { x: box.x + box.width / 2 + colShift, y: box.y + box.height / 2 + hourPx * 3 });
  await expect(page.getByTestId('drop-shade-start-pill')).toContainText('13:00');
  await expect(page.getByTestId('drop-shade-end-pill')).toContainText('14:00');
  await page.mouse.up();

  await expect(page.getByLabel('Temple, 13:00–14:00').first()).toBeVisible();
  await expect(page.getByText('2026-04-01 · 0 stops')).toBeVisible();
  await expect(page.getByText('2026-04-02 · 1 stops')).toBeVisible();

  const snap = await api.get(`/api/projects/${p.id}/versions?blockId=${blk.id}`);
  expect(snap.some((v: { action: string }) => v.action === 'move_block')).toBe(true);
  const after = (await (await page.request.get(`/api/projects/${p.id}/versions/${snap[0].id}`)).json()).snapshot.blocks[0];
  expect(after.startUtc).toBe(jst('2026-04-02', '13:00'));
  expect(after.endUtc).toBe(jst('2026-04-02', '14:00'));
});

test('dragging the bottom handle resizes a block', async ({ page, api }) => {
  const p = await api.createProject({ name: 'Resize' });
  const [blk] = await seedBlocks(api, p.id, [{ topic: 'Museum', date: '2026-04-01', start: '10:00', end: '11:00' }]);
  await openProject(page, p.id);

  const seg = page.getByLabel('Museum, 10:00–11:00').first();
  const hourPx = (await seg.boundingBox())!.height;
  await seg.hover();
  const handle = page.getByTestId(`block-resize-end-${blk.id}`).first();
  const hb = (await handle.boundingBox())!;
  await drag(page, { x: hb.x + hb.width / 2, y: hb.y + hb.height / 2 }, { x: hb.x + hb.width / 2, y: hb.y + hb.height / 2 + hourPx });
  await page.mouse.up();

  // the end moves later, snapped to the 15-minute grid; the DOM label and the server agree
  const versions0 = await api.get(`/api/projects/${p.id}/versions?blockId=${blk.id}`);
  const stored = (await (await page.request.get(`/api/projects/${p.id}/versions/${versions0[0].id}`)).json()).snapshot.blocks[0];
  expect(stored.startUtc).toBe(jst('2026-04-01', '10:00'));
  expect(stored.endUtc).toBeGreaterThan(jst('2026-04-01', '11:00'));
  expect((stored.endUtc - stored.startUtc) % (15 * 60_000)).toBe(0);
  const end = new Date(stored.endUtc + 9 * 3600_000).toISOString().slice(11, 16);
  await expect(page.getByLabel(`Museum, 10:00–${end}`).first()).toBeVisible();
  const versions = await api.get(`/api/projects/${p.id}/versions?blockId=${blk.id}`);
  expect(versions.some((v: { action: string }) => v.action === 'resize_block')).toBe(true);
});
