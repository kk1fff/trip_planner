import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type ToolText = { content: Array<{ type: string; text?: string }> };
const text = (r: unknown): string => (r as ToolText).content[0]?.text ?? '';
const json = (r: unknown): any => {
  const t = text(r);
  try {
    return JSON.parse(t);
  } catch {
    return { error: t }; // schema-validation failures come back as plain-text MCP errors
  }
};

test('MCP tools: block/hotel/plan/version tools, places semantics, validation, cross-project guards', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tripcanvas-mcp-tools-'));
  const prev = process.env.DATA_DIR;
  process.env.DATA_DIR = tmp;
  const db = await import('./db.js');
  const { createTripPlannerMcpServer } = await import('./mcp.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

  const connect = async (scope: { sessionId?: string; projectId?: string }) => {
    const server = createTripPlannerMcpServer(scope);
    const client = new Client({ name: 'tools-test', version: '1.0.0' });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(s), client.connect(c)]);
    return { client, call: async (name: string, args: Record<string, unknown> = {}) => json(await client.callTool({ name, arguments: args })), close: () => Promise.all([client.close(), server.close()]) };
  };

  try {
    const proj = db.createProject({ name: 'Tokyo', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01', '2026-04-02'] });
    const other = db.createProject({ name: 'Other', homeTimezone: 'Europe/Paris' });
    const sess = db.createSession(proj.id);
    const m = await connect({ projectId: proj.id });

    // tool surface
    const names = (await m.client.listTools()).tools.map((t) => t.name).sort();
    for (const n of ['augment_block', 'build_full_plan', 'create_block', 'create_project', 'delete_block', 'get_active_context', 'get_map_snapshot', 'get_project_plan', 'get_session_info', 'list_project_versions', 'remove_day_hotel', 'restore_project_version', 'set_day_hotel']) {
      assert.ok(names.includes(n), `tool ${n} is registered`);
    }

    // ---- create_block ----
    const created = await m.call('create_block', {
      date: '2026-04-01', startTime: '10:00', endTime: '11:30', topic: 'Senso-ji', location: 'Asakusa', lat: 35.7148, lng: 139.7967,
      category: 'sightseeing', notes: 'Go early',
      places: [{ type: 'cafe', title: 'Coffee', address: 'x', lat: 35.7, lng: 139.8 }, { type: 'other', title: 'Shop' }],
    });
    assert.ok(!created.error, created.error);
    const blk = db.listBlocks(proj.id)[0];
    assert.equal(blk.topic, 'Senso-ji');
    assert.equal(blk.updatedBy, 'agent');
    assert.equal(blk.startUtc, Date.UTC(2026, 3, 1, 1, 0), '10:00 JST == 01:00Z');
    assert.equal(blk.endUtc, Date.UTC(2026, 3, 1, 2, 30));
    assert.deepEqual(blk.places.map((p) => p.type), ['cafe', 'other']);

    const badType = await m.call('create_block', { date: '2026-04-01', startTime: '10:00', endTime: '11:00', topic: 'X', places: [{ type: 'bogus', title: 'Shop' }] });
    assert.match(badType.error, /Invalid enum value/, 'unknown place types are rejected by the tool schema');
    assert.equal(db.listBlocks(proj.id).length, 1);

    // explicit timezone is honored
    const paris = await m.call('create_block', { date: '2026-04-01', startTime: '09:00', endTime: '10:00', topic: 'Louvre', timezone: 'Europe/Paris' });
    assert.ok(!paris.error);
    assert.ok(db.listBlocks(proj.id).some((b) => b.topic === 'Louvre' && b.startUtc === Date.UTC(2026, 3, 1, 7, 0)));

    // cross-midnight with endDate
    await m.call('create_block', { date: '2026-04-01', endDate: '2026-04-02', startTime: '23:00', endTime: '01:00', topic: 'Night bus' });
    const night = db.listBlocks(proj.id).find((b) => b.topic === 'Night bus')!;
    assert.equal(night.endUtc - night.startUtc, 2 * 3600_000);

    // transition
    await m.call('create_block', { kind: 'transition', date: '2026-04-01', startTime: '11:30', endTime: '12:00', topic: 'Metro', travelMode: 'transit', durationText: '30 min', costEstimate: '¥210' });
    const tr = db.listBlocks(proj.id).find((b) => b.kind === 'transition')!;
    assert.equal(tr.durationText, '30 min');
    assert.equal(tr.costEstimate, '¥210');

    // validation: bad timezone / bad time are reported as errors, nothing created
    const before = db.listBlocks(proj.id).length;
    const badTime = await m.call('create_block', { date: '2026-04-01', startTime: '25:99', endTime: '26:00', topic: 'Bad' });
    assert.ok(badTime.error, 'out-of-range time rejected');
    assert.equal(db.listBlocks(proj.id).length, before);
    const noScope = await (await connect({})).call('create_block', { date: '2026-04-01', startTime: '10:00', endTime: '11:00', topic: 'x' });
    assert.match(noScope.error, /sessionId or projectId/);

    // ---- augment_block ----
    const aug = await m.call('augment_block', { blockId: blk.id, topic: 'Senso-ji Temple', appendNotes: 'Closes at 17:00', addPlaces: [{ type: 'shop', title: 'Nakamise' }] });
    assert.ok(!aug.error, aug.error);
    let cur = db.getBlock(blk.id)!;
    assert.equal(cur.topic, 'Senso-ji Temple');
    assert.match(cur.notes, /Go early/);
    assert.match(cur.notes, /Closes at 17:00/);
    assert.equal(cur.places.length, 3, 'addPlaces appends');
    await m.call('augment_block', { blockId: blk.id, places: [{ type: 'sight', title: 'Only one' }] });
    cur = db.getBlock(blk.id)!;
    assert.deepEqual(cur.places.map((p) => p.title), ['Only one'], 'places replaces');
    await m.call('augment_block', { blockId: blk.id, notes: 'Replaced' });
    assert.equal(db.getBlock(blk.id)!.notes, 'Replaced');
    assert.equal(db.getBlock(blk.id)!.places.length, 1, 'places untouched when omitted');
    await m.call('augment_block', { blockId: blk.id, date: '2026-04-02', startTime: '08:00', endTime: '09:00' });
    assert.equal(db.getBlock(blk.id)!.startUtc, Date.UTC(2026, 3, 1, 23, 0), 'moved to 04-02 08:00 JST');

    const missing = await m.call('augment_block', { blockId: 'blk_nope', topic: 'x' });
    assert.ok(missing.error);
    const noTarget = await m.call('augment_block', { topic: 'x' });
    assert.ok(noTarget.error, 'no blockId and no active block in project mode');

    // session mode: omitted blockId targets the user's active block
    db.updateSessionState(sess.sessionId, { activeBlockId: blk.id });
    const s = await connect({ sessionId: sess.sessionId });
    const viaActive = await s.call('augment_block', { topic: 'Via active block' });
    assert.ok(!viaActive.error, viaActive.error);
    assert.equal(db.getBlock(blk.id)!.topic, 'Via active block');

    // ---- set_day_hotel / remove_day_hotel ----
    const hot = await m.call('set_day_hotel', { slot: 'start', localDate: '2026-04-01', localTime: '08:30', name: 'Hotel Gracery', lat: 35.695, lng: 139.701 });
    assert.ok(!hot.error, hot.error);
    assert.equal(hot.hotel.name, 'Hotel Gracery');
    assert.equal(hot.hotel.instantUtc, Date.UTC(2026, 2, 31, 23, 30));
    const hotAgain = await m.call('set_day_hotel', { slot: 'start', localDate: '2026-04-01', name: 'Renamed' });
    assert.equal(hotAgain.hotel.id, hot.hotel.id, 'upsert');
    assert.equal(hotAgain.hotel.instantUtc, null, 'flexible time when omitted');
    assert.equal(db.listHotels(proj.id).length, 1);
    assert.ok((await m.call('set_day_hotel', { slot: 'end', localDate: 'bad', name: 'x' })).error);

    const foreign = db.upsertDayHotel({ projectId: other.id, slot: 'start', localDate: '2026-04-01', name: 'Not yours' });
    const guard = await m.call('remove_day_hotel', { hotelId: foreign.id });
    assert.equal(guard.deleted, false);
    assert.ok(db.getHotel(foreign.id), 'hotel in another project untouched');
    assert.equal((await m.call('remove_day_hotel', { hotelId: hot.hotel.id })).deleted, true);
    assert.equal(db.listHotels(proj.id).length, 0);

    // ---- delete_block ----
    const foreignBlock = db.createBlock({ projectId: other.id, startUtc: 1, endUtc: 2, topic: 'Foreign' });
    const g2 = await m.call('delete_block', { blockId: foreignBlock.id });
    assert.equal(g2.deleted, false);
    assert.ok(db.getBlock(foreignBlock.id), 'block in another project untouched');
    assert.equal((await m.call('delete_block', { blockId: tr.id })).deleted, true);
    assert.equal(db.getBlock(tr.id), null);

    // ---- build_full_plan ----
    const planned = await m.call('build_full_plan', {
      name: 'Kyoto', homeTimezone: 'Asia/Tokyo', dates: ['2026-05-01'],
      hotels: [{ slot: 'end', localDate: '2026-05-02', name: 'Ryokan' }],
      blocks: [
        { date: '2026-05-01', startTime: '09:00', endTime: '10:00', topic: 'Kinkaku-ji', places: [{ type: 'cafe', title: 'Tea' }] },
        { date: '2026-05-02', startTime: '09:00', endTime: '10:00', topic: 'Fushimi Inari' },
      ],
    });
    assert.equal(planned.blocksCreated, 2);
    assert.equal(planned.hotelsCreated, 1);
    assert.deepEqual(db.getProject(proj.id)!.dates, ['2026-05-01', '2026-05-02'], 'dates derived from blocks + hotels, sorted');
    assert.equal(db.getProject(proj.id)!.name, 'Kyoto');
    assert.deepEqual(db.listBlocks(proj.id).map((b) => b.topic).sort(), ['Fushimi Inari', 'Kinkaku-ji'], 'clearExisting defaults to true');
    await m.call('build_full_plan', { clearExisting: false, blocks: [{ date: '2026-05-03', startTime: '09:00', endTime: '10:00', topic: 'Appended' }] });
    assert.equal(db.listBlocks(proj.id).length, 3);
    assert.ok((await m.call('build_full_plan', { blocks: [{ date: '2026-05-03', startTime: '9am', endTime: '10:00', topic: 'x' }] })).error);

    // ---- versions ----
    const list = await m.call('list_project_versions', {});
    assert.ok(list.versions.length >= 3);
    assert.equal((await m.call('list_project_versions', { actor: 'user' })).versions.filter((v: any) => v.actor !== 'user').length, 0);
    assert.equal((await m.call('list_project_versions', { limit: 2 })).versions.length, 2);
    const plan = await m.call('get_project_plan', {});
    assert.ok(plan.project || plan.projectId || plan.blocks, 'plan payload returned');

    // restore: pick the version right before build_full_plan wiped things → Louvre/Night bus come back
    const all = (await m.call('list_project_versions', { limit: 100 })).versions as Array<{ id: string; action: string; versionNum: number }>;
    const target = all.filter((v) => v.versionNum < Math.max(...all.map((x) => x.versionNum))).find((v) => v.action === 'mcp:delete_block');
    assert.ok(target, 'found the delete_block version');
    const restored = await m.call('restore_project_version', { versionId: target.id });
    assert.ok(!restored.error, restored.error);
    assert.ok(db.listBlocks(proj.id).some((b) => b.topic === 'Louvre'), 'restore re-creates earlier blocks');
    assert.ok(!db.listBlocks(proj.id).some((b) => b.topic === 'Kinkaku-ji'));
    assert.ok((await m.call('restore_project_version', { versionId: 'nope' })).error);
    db.ensureBaselineVersion(other.id);
    const foreignVersion = db.listProjectVersions(other.id, {})[0];
    assert.ok(foreignVersion, 'other project has a version');
    assert.ok((await m.call('restore_project_version', { versionId: foreignVersion.id })).error, 'cannot restore another project\'s version');

    // ---- create_project is not allowed when scoped ----
    assert.ok((await m.call('create_project', { name: 'Nope' })).error);

    await Promise.all([m.close(), s.close()]);
  } finally {
    db.closeDatabase();
    if (prev === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
