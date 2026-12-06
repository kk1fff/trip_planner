import test from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './testutil.js';
import { createTripPlannerMcpServer } from './mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  diffDaysIso,
  formatMinutes,
  projectBlockSegments,
  projectHotel,
  resolveTransitionEndpoints,
  utcMsToZonedParts,
  zonedLocalToUtcMs,
} from '../shared/timezone.js';
import { computeVersionDiff, summarizeVersionDiff } from '../shared/versioning.js';
import type { DayHotel, Project, ProjectVersionSnapshot, TripBlock } from '../shared/types.js';

test('IANA timezone conversion and midnight block splitting', () => {
  const startUtc = zonedLocalToUtcMs('2026-05-14', 9 * 60, 'Asia/Tokyo');
  const endUtc = zonedLocalToUtcMs('2026-05-14', 18 * 60, 'Asia/Tokyo');

  const tokyoParts = utcMsToZonedParts(startUtc, 'Asia/Tokyo');
  assert.equal(tokyoParts.dateStr, '2026-05-14');
  assert.equal(tokyoParts.minutes, 9 * 60);

  const laStart = utcMsToZonedParts(startUtc, 'America/Los_Angeles');
  assert.equal(laStart.dateStr, '2026-05-13');
  assert.equal(laStart.minutes, 17 * 60);

  const block: TripBlock = {
    id: 'blk_test',
    projectId: 'proj_1',
    kind: 'activity',
    startUtc,
    endUtc,
    topic: 'Full Day Tour',
    location: 'Tokyo',
    address: '',
    lat: 35.68,
    lng: 139.76,
    category: 'sightseeing',
    travelMode: 'transit',
    durationText: '',
    costEstimate: '',
    notes: '',
    places: [],
    updatedBy: 'user',
    createdAt: '',
    updatedAt: '',
  };

  const tokyoSegs = projectBlockSegments(block, 'Asia/Tokyo');
  assert.equal(tokyoSegs.length, 1);
  assert.equal(tokyoSegs[0].dateStr, '2026-05-14');
  assert.equal(tokyoSegs[0].part, 'single');

  const laSegs = projectBlockSegments(block, 'America/Los_Angeles');
  assert.equal(laSegs.length, 2);
  assert.equal(laSegs[0].dateStr, '2026-05-13');
  assert.equal(laSegs[0].startMin, 17 * 60);
  assert.equal(laSegs[0].endMin, 1440);
  assert.equal(laSegs[0].part, 'start');
  assert.equal(laSegs[1].dateStr, '2026-05-14');
  assert.equal(laSegs[1].startMin, 0);
  assert.equal(laSegs[1].endMin, 2 * 60);
  assert.equal(laSegs[1].part, 'cont');
});

test('Late-night block after 23:45 clamps cleanly to 1440 (24:00)', () => {
  const startUtc = zonedLocalToUtcMs('2026-05-14', 23 * 60 + 50, 'Asia/Tokyo');
  const endUtc = zonedLocalToUtcMs('2026-05-14', 24 * 60, 'Asia/Tokyo');
  const lateBlock: TripBlock = {
    id: 'blk_late',
    projectId: 'proj_1',
    kind: 'activity',
    startUtc,
    endUtc,
    topic: 'Late Arrival',
    location: 'Tokyo',
    address: '',
    lat: null,
    lng: null,
    category: 'other',
    travelMode: 'transit',
    durationText: '',
    costEstimate: '',
    notes: '',
    places: [],
    updatedBy: 'user',
    createdAt: '',
    updatedAt: '',
  };

  const segs = projectBlockSegments(lateBlock, 'Asia/Tokyo');
  assert.equal(segs.length, 1);
  assert.equal(segs[0].startMin, 1430);
  assert.equal(segs[0].endMin, 1440);
  assert.equal(segs[0].isLast, true);
  assert.equal(formatMinutes(segs[0].endMin), '24:00');
});

test('Multi-day cross-midnight segmentation preserves start, mid, and end segments accurately', () => {
  assert.equal(diffDaysIso('2026-12-06', '2026-12-08'), 2);
  assert.equal(diffDaysIso('2026-12-08', '2026-12-06'), -2);

  const startUtc = zonedLocalToUtcMs('2026-12-06', 22 * 60 + 30, 'Asia/Tokyo');
  const endUtc = zonedLocalToUtcMs('2026-12-08', 1 * 60 + 15, 'Asia/Tokyo');
  const multiDayBlock: TripBlock = {
    id: 'blk_multi',
    projectId: 'proj_1',
    kind: 'activity',
    startUtc,
    endUtc,
    topic: 'Overnight Ferry',
    location: 'Tokyo Bay',
    address: '',
    lat: null,
    lng: null,
    category: 'activity',
    travelMode: 'transit',
    durationText: '',
    costEstimate: '',
    notes: '',
    places: [],
    updatedBy: 'user',
    createdAt: '',
    updatedAt: '',
  };

  const segs = projectBlockSegments(multiDayBlock, 'Asia/Tokyo');
  assert.equal(segs.length, 3);
  assert.deepEqual(
    segs.map((s) => ({
      dateStr: s.dateStr,
      startMin: s.startMin,
      endMin: s.endMin,
      part: s.part,
      isLast: s.isLast,
    })),
    [
      { dateStr: '2026-12-06', startMin: 1350, endMin: 1440, part: 'start', isLast: false },
      { dateStr: '2026-12-07', startMin: 0, endMin: 1440, part: 'cont', isLast: false },
      { dateStr: '2026-12-08', startMin: 0, endMin: 75, part: 'cont', isLast: true },
    ]
  );
});

test('Hotel timezone boundary policies (follow-tz vs pin-local)', () => {
  const departUtc = zonedLocalToUtcMs('2026-05-14', 8 * 60 + 30, 'Asia/Tokyo');
  const hotel: DayHotel = {
    id: 'htl_1',
    projectId: 'proj_1',
    slot: 'start',
    localDate: '2026-05-14',
    localTimezone: 'Asia/Tokyo',
    localTime: '08:30',
    instantUtc: departUtc,
    name: 'Shinjuku Granbell',
    location: 'Shinjuku, Tokyo',
    address: '',
    lat: 35.695,
    lng: 139.704,
    notes: '',
    updatedAt: '',
  };

  const shifted = projectHotel(hotel, 'America/Los_Angeles', 'follow-tz');
  assert.equal(shifted.displayDate, '2026-05-13');
  assert.match(shifted.displayTime, /16:30/);

  const pinned = projectHotel(hotel, 'America/Los_Angeles', 'pin-local');
  assert.equal(pinned.displayDate, '2026-05-14');
  assert.match(pinned.displayTime, /08:30/);
});

test('Multi-day Transition endpoints resolve to each day’s Start/End hotels instead of leaking across days', () => {
  const project: Project = {
    id: 'proj_1',
    name: 'Tokyo to Kyoto',
    description: '',
    homeTimezone: 'Asia/Tokyo',
    dates: ['2026-05-14', '2026-05-15'],
    createdAt: '',
    updatedAt: '',
  };

  const hotels: DayHotel[] = [
    {
      id: 'htl_d1_start',
      projectId: 'proj_1',
      slot: 'start',
      localDate: '2026-05-14',
      localTimezone: 'Asia/Tokyo',
      localTime: '08:30',
      instantUtc: zonedLocalToUtcMs('2026-05-14', 510, 'Asia/Tokyo'),
      name: 'Tokyo Hotel',
      location: 'Shinjuku',
      address: '',
      lat: 35.69,
      lng: 139.7,
      notes: '',
      updatedAt: '',
    },
    {
      id: 'htl_d1_end',
      projectId: 'proj_1',
      slot: 'end',
      localDate: '2026-05-14',
      localTimezone: 'Asia/Tokyo',
      localTime: '21:00',
      instantUtc: zonedLocalToUtcMs('2026-05-14', 1260, 'Asia/Tokyo'),
      name: 'Tokyo Hotel',
      location: 'Shinjuku',
      address: '',
      lat: 35.69,
      lng: 139.7,
      notes: '',
      updatedAt: '',
    },
    {
      id: 'htl_d2_start',
      projectId: 'proj_1',
      slot: 'start',
      localDate: '2026-05-15',
      localTimezone: 'Asia/Tokyo',
      localTime: '08:00',
      instantUtc: zonedLocalToUtcMs('2026-05-15', 480, 'Asia/Tokyo'),
      name: 'Kyoto Ryokan',
      location: 'Kyoto',
      address: '',
      lat: 35.0,
      lng: 135.76,
      notes: '',
      updatedAt: '',
    },
  ];

  const base: Omit<TripBlock, 'id' | 'startUtc' | 'endUtc' | 'topic' | 'kind'> = {
    projectId: 'proj_1',
    location: 'Place',
    address: '',
    lat: 35.7,
    lng: 139.7,
    category: 'sightseeing',
    travelMode: 'transit',
    durationText: '',
    costEstimate: '',
    notes: '',
    places: [],
    updatedBy: 'user',
    createdAt: '',
    updatedAt: '',
  };

  const d1Act: TripBlock = {
    ...base,
    id: 'blk_d1',
    kind: 'activity',
    startUtc: zonedLocalToUtcMs('2026-05-14', 600, 'Asia/Tokyo'),
    endUtc: zonedLocalToUtcMs('2026-05-14', 720, 'Asia/Tokyo'),
    topic: 'Senso-ji',
  };
  const d1EveningTr: TripBlock = {
    ...base,
    id: 'tr_d1_end',
    kind: 'transition',
    startUtc: zonedLocalToUtcMs('2026-05-14', 720, 'Asia/Tokyo'),
    endUtc: zonedLocalToUtcMs('2026-05-14', 765, 'Asia/Tokyo'),
    topic: 'Back to Hotel',
  };
  const d2MorningTr: TripBlock = {
    ...base,
    id: 'tr_d2_start',
    kind: 'transition',
    startUtc: zonedLocalToUtcMs('2026-05-15', 510, 'Asia/Tokyo'),
    endUtc: zonedLocalToUtcMs('2026-05-15', 540, 'Asia/Tokyo'),
    topic: 'Ryokan to Fushimi',
  };
  const d2Act: TripBlock = {
    ...base,
    id: 'blk_d2',
    kind: 'activity',
    startUtc: zonedLocalToUtcMs('2026-05-15', 540, 'Asia/Tokyo'),
    endUtc: zonedLocalToUtcMs('2026-05-15', 690, 'Asia/Tokyo'),
    topic: 'Fushimi Inari',
  };

  const allBlocks = [d1Act, d1EveningTr, d2MorningTr, d2Act];

  // Day 1 evening transition must resolve to Day 1 End Hotel (NOT Day 2 Fushimi Inari!)
  const d1Res = resolveTransitionEndpoints(project, allBlocks, hotels, d1EveningTr);
  assert.equal(d1Res.from.label, 'Senso-ji');
  assert.equal(d1Res.from.source, 'Previous Block');
  assert.equal(d1Res.from.blockId, 'blk_d1');
  assert.equal(d1Res.to.label, 'Tokyo Hotel');
  assert.equal(d1Res.to.source, 'Day End Hotel');
  assert.equal(d1Res.to.hotelId, 'htl_d1_end');

  // Day 2 morning transition must resolve from Day 2 Start Hotel (NOT Day 1 Senso-ji!)
  const d2Res = resolveTransitionEndpoints(project, allBlocks, hotels, d2MorningTr);
  assert.equal(d2Res.from.label, 'Kyoto Ryokan');
  assert.equal(d2Res.from.source, 'Day Start Hotel');
  assert.equal(d2Res.from.hotelId, 'htl_d2_start');
  assert.equal(d2Res.to.label, 'Fushimi Inari');
  assert.equal(d2Res.to.source, 'Next Block');
  assert.equal(d2Res.to.blockId, 'blk_d2');
});

test('Version diff engine tracks added, modified, and removed blocks/hotels accurately', () => {
  const b1: TripBlock = {
    id: 'blk_a',
    projectId: 'proj_1',
    kind: 'activity',
    startUtc: zonedLocalToUtcMs('2026-05-14', 540, 'Asia/Tokyo'),
    endUtc: zonedLocalToUtcMs('2026-05-14', 660, 'Asia/Tokyo'),
    topic: 'Senso-ji',
    location: 'Asakusa',
    address: '',
    lat: 35.7148,
    lng: 139.7967,
    category: 'sightseeing',
    travelMode: 'transit',
    durationText: '',
    costEstimate: '',
    notes: 'Original note',
    places: [],
    updatedBy: 'user',
    createdAt: '',
    updatedAt: '',
  };
  const b2: TripBlock = {
    ...b1,
    id: 'blk_b',
    startUtc: zonedLocalToUtcMs('2026-05-14', 720, 'Asia/Tokyo'),
    endUtc: zonedLocalToUtcMs('2026-05-14', 840, 'Asia/Tokyo'),
    topic: 'Tsukiji Market',
  };
  const b3: TripBlock = {
    ...b1,
    id: 'blk_c',
    startUtc: zonedLocalToUtcMs('2026-05-14', 900, 'Asia/Tokyo'),
    endUtc: zonedLocalToUtcMs('2026-05-14', 1020, 'Asia/Tokyo'),
    topic: 'teamLab Planets',
    updatedBy: 'agent',
  };

  const prevSnap: ProjectVersionSnapshot = {
    project: { name: 'Tokyo', description: '', homeTimezone: 'Asia/Tokyo', dates: ['2026-05-14'] },
    blocks: [b1, b2],
    hotels: [],
  };
  const nextSnap: ProjectVersionSnapshot = {
    project: { name: 'Tokyo', description: '', homeTimezone: 'Asia/Tokyo', dates: ['2026-05-14'] },
    blocks: [{ ...b1, notes: 'Agent enriched note', updatedBy: 'agent' }, b3],
    hotels: [],
  };

  const diff = computeVersionDiff(prevSnap, nextSnap);
  assert.equal(diff.addedCount, 1);
  assert.equal(diff.modifiedCount, 1);
  assert.equal(diff.removedCount, 1);
  assert.equal(diff.blocks.find((d) => d.id === 'blk_c')?.status, 'added');
  assert.equal(diff.blocks.find((d) => d.id === 'blk_b')?.status, 'removed');
  const mod = diff.blocks.find((d) => d.id === 'blk_a');
  assert.equal(mod?.status, 'modified');
  assert.equal(mod?.changes?.[0].field, 'notes');
  assert.match(summarizeVersionDiff('mcp:augment_block', diff), /\+1 blocks/);

  // Coordinate-only update on a block and address/coordinate update on a hotel must be detected
  const hotelBefore: DayHotel = {
    id: 'htl_1',
    projectId: 'proj_1',
    slot: 'start',
    localDate: '2026-05-14',
    localTimezone: 'Asia/Tokyo',
    localTime: '08:30',
    instantUtc: null,
    name: 'Conrad Tokyo',
    location: 'Shiodome',
    address: '',
    lat: null,
    lng: null,
    notes: '',
    updatedAt: '',
  };
  const coordDiff = computeVersionDiff(
    { ...prevSnap, blocks: [b1], hotels: [hotelBefore] },
    {
      ...prevSnap,
      blocks: [{ ...b1, lat: 35.715, lng: 139.797 }],
      hotels: [{ ...hotelBefore, address: '1-9-1 Higashi-Shinbashi', lat: 35.6628, lng: 139.7611 }],
    }
  );
  assert.equal(coordDiff.modifiedCount, 2);
  assert.equal(coordDiff.blocks[0].changes?.[0].field, 'coordinates');
  assert.equal(coordDiff.hotels[0].changes?.some((c) => c.field === 'address'), true);
  assert.equal(coordDiff.hotels[0].changes?.some((c) => c.field === 'coordinates'), true);
  assert.match(
    summarizeVersionDiff('resize_block', {
      ...coordDiff,
      hotels: [],
      modifiedCount: 1,
    }),
    /^Resized "Senso-ji"/
  );
});

type ToolText = { content: Array<{ type: string; text?: string }> };
const firstText = (r: unknown): string => (r as ToolText).content[0]?.text ?? '';

test('Project-first model: sessions are bound to one project; MCP works with or without a session; MCP never extends session life', async () => {
  const dbMod = await openTestDb();
  const WRITE_TOOLS = new Set(['create_block', 'augment_block', 'delete_block', 'set_day_hotel', 'remove_day_hotel', 'build_full_plan', 'restore_project_version']);

  const connect = async (scope?: { sessionId?: string; projectId?: string }) => {
    const server = createTripPlannerMcpServer(scope ?? {}, { store: dbMod.store, hub: dbMod.hub });
    const client = new Client({ name: 'verify-test', version: '1.0.0' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(sT), client.connect(cT)]);
    // Behave like a well-behaved agent: send the project's current version token with writes.
    const rawCall = client.callTool.bind(client);
    (client as { callTool: unknown }).callTool = async (req: { name: string; arguments?: Record<string, unknown> }) => {
      const args = req.arguments ?? {};
      if (WRITE_TOOLS.has(req.name) && args.baseVersion === undefined) {
        const pid = scope?.projectId ?? (scope?.sessionId ? (await dbMod.getSession(scope.sessionId))?.projectId : undefined);
        if (pid) return rawCall({ ...req, arguments: { ...args, baseVersion: await dbMod.tokenFor(pid) } });
      }
      return rawCall(req);
    };
    return { client, close: () => Promise.all([client.close(), server.close()]) };
  };

  try {
    const projA1 = (await dbMod.createProject({ name: 'Tokyo' })).id;
    const projA2 = (await dbMod.createProject({ name: 'Kyoto Extension' })).id;
    assert.match(projA1, /^[0-9a-f-]{36}$/); // real UUIDs

    const sessA = (await dbMod.createSession(projA1));
    const sessB = (await dbMod.createSession(projA2));
    assert.equal(sessA.projectId, projA1);
    assert.equal((await dbMod.getSession(sessA.sessionId))?.projectId, projA1);
    assert.equal((await dbMod.getSession('sess_does_not_exist')), null);
    assert.equal((await dbMod.getSessionMapSnapshot(sessA.sessionId)), null);

    // Several sessions can share one project
    const sessA2 = (await dbMod.createSession(projA1));
    assert.notEqual(sessA2.sessionId, sessA.sessionId);
    assert.equal((await dbMod.listProjectSessions(projA1)).length, 2);

    // ---- map snapshots (per session) ----
    const tinyPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const baseSnap = {
      width: 800,
      height: 600,
      zoom: 13,
      center: { lat: 35.6812, lng: 139.7671 },
      bounds: { north: 35.75, south: 35.61, east: 139.85, west: 139.68 },
    };

    const saved = (await dbMod.upsertSessionMapSnapshot(sessA.sessionId, {
      ...baseSnap,
      imageBase64: `data:image/png;base64,${tinyPngB64}`,
      drawings: [
        { id: 'stroke_valid', color: '#2563eb', points: [[35.6812, 139.7671], [35.6912, 139.7771], [999, 999]] },
        { id: 'stroke_bad_color', color: 'javascript:alert(1)', points: [[35.68, 139.76], [35.69, 139.77]] },
        { id: 'stroke_single_pt_dropped', color: '#ef4444', points: [[35.68, 139.76]] },
      ],
    }));
    assert.equal(saved.projectId, projA1);
    assert.equal(saved.imageBase64, tinyPngB64);
    assert.equal(saved.drawings.length, 2);
    assert.equal(saved.drawings[0].points.length, 2);
    assert.equal(saved.drawings[1].color, '#ef4444');

    const tinyJpegB64 = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
    ]).toString('base64');
    const savedB = (await dbMod.upsertSessionMapSnapshot(sessB.sessionId, {
      ...baseSnap,
      imageBase64: `data:image/jpeg;base64,${tinyJpegB64}`,
      drawings: [{ id: 'kyoto_stroke', color: '#d97706', points: [[35.01, 135.76], [35.02, 135.77]] }],
    }));
    assert.equal(savedB.mimeType, 'image/jpeg');
    assert.equal((await dbMod.getSessionMapSnapshot(sessA.sessionId))?.drawings.length, 2);
    assert.equal((await dbMod.getSessionMapSnapshot(sessB.sessionId))?.drawings[0].id, 'kyoto_stroke');
    // A second session on the same project has its own (empty) drawings
    assert.equal((await dbMod.getSessionMapSnapshot(sessA2.sessionId)), null);

    await assert.rejects(
      () => dbMod.upsertSessionMapSnapshot(sessA.sessionId, { ...baseSnap, imageBase64: Buffer.from('not-a-png-file').toString('base64'), drawings: [] }),
      /Invalid or oversized PNG\/JPEG snapshot payload/
    );
    await assert.rejects(
      () => dbMod.upsertSessionMapSnapshot(sessA.sessionId, { ...baseSnap, imageBase64: `${tinyPngB64}${'A'.repeat(4_000_000)}`, drawings: [] }),
      /Invalid or oversized PNG\/JPEG snapshot payload/
    );
    await assert.rejects(
      () => dbMod.upsertSessionMapSnapshot(sessA.sessionId, { ...baseSnap, imageBase64: tinyPngB64, center: { lat: null as unknown as number, lng: 139.76 }, drawings: [] }),
      /Invalid center\.lat/
    );
    await assert.rejects(
      () => dbMod.upsertSessionMapSnapshot('sess_nope', { ...baseSnap, imageBase64: tinyPngB64, drawings: [] }),
      /Session not found or expired/
    );

    // ---- selection is validated against the session's own project and pruned on delete ----
    const blkA = (await dbMod.createBlock({
      projectId: projA1,
      kind: 'activity',
      startUtc: zonedLocalToUtcMs('2026-05-14', 540, 'Asia/Tokyo'),
      endUtc: zonedLocalToUtcMs('2026-05-14', 660, 'Asia/Tokyo'),
      topic: 'Tokyo Seed Stop',
    }));
    const blkOther = (await dbMod.createBlock({
      projectId: projA2,
      kind: 'activity',
      startUtc: zonedLocalToUtcMs('2026-05-14', 540, 'Asia/Tokyo'),
      endUtc: zonedLocalToUtcMs('2026-05-14', 660, 'Asia/Tokyo'),
      topic: 'Kyoto Seed Stop',
    }));
    const hotelA = (await dbMod.upsertDayHotel({
      projectId: projA1,
      slot: 'start',
      localDate: '2026-05-14',
      localTimezone: 'Asia/Tokyo',
      localTime: '08:30',
      name: 'Tokyo Seed Hotel',
    }));
    const upd = (await dbMod.updateSessionState(sessA.sessionId, {
      selectedNodes: [`blk:${blkA.id}`, `blk:${blkOther.id}`, `hotel:${hotelA.id}`],
      activeBlockId: blkA.id,
    }));
    assert.deepEqual(upd.selectedNodes, [`blk:${blkA.id}`, `hotel:${hotelA.id}`]);
    await assert.rejects(
      () => dbMod.updateSessionState(sessA.sessionId, { activeBlockId: blkOther.id }),
      /does not belong to this project/
    );
    (await dbMod.updateSessionState(sessA2.sessionId, { selectedNodes: [`blk:${blkA.id}`] }));

    // ---- MCP in SESSION mode: project implied, user context visible ----
    {
      const c = await connect({ sessionId: sessA.sessionId });
      const info = JSON.parse(firstText(await c.client.callTool({ name: 'get_session_info', arguments: {} }))) as {
        connectionScope: string;
        resolved: { mode: string; projectId: string; sessionId: string };
      };
      assert.equal(info.connectionScope, 'session');
      assert.equal(info.resolved.projectId, projA1);
      assert.equal(info.resolved.sessionId, sessA.sessionId);

      const ctxJson = JSON.parse(firstText(await c.client.callTool({ name: 'get_active_context', arguments: {} }))) as {
        mode: string;
        orderedSelectedNodes: Array<{ nodeKey: string }>;
        activeBlock: { id: string } | null;
        mapSnapshot?: { available: boolean; drawingCount: number; hint: string };
      };
      assert.equal(ctxJson.mode, 'session');
      assert.deepEqual(ctxJson.orderedSelectedNodes.map((n) => n.nodeKey), [`blk:${blkA.id}`, `hotel:${hotelA.id}`]);
      assert.equal(ctxJson.activeBlock?.id, blkA.id);
      assert.equal(ctxJson.mapSnapshot?.available, true);
      assert.equal(ctxJson.mapSnapshot?.drawingCount, 2);
      assert.match(ctxJson.mapSnapshot?.hint ?? '', /get_map_snapshot/);

      const parts = (await c.client.callTool({ name: 'get_map_snapshot', arguments: {} })).content as Array<{
        type: string;
        mimeType?: string;
        data?: string;
        text?: string;
      }>;
      assert.equal(parts.length, 2);
      assert.equal(parts[0].type, 'image');
      assert.equal(parts[0].mimeType, 'image/png');
      const snapMeta = JSON.parse(parts[1].text ?? '{}') as { projectId: string; drawingCount: number };
      assert.equal(snapMeta.projectId, projA1);
      assert.equal(snapMeta.drawingCount, 2);

      // other project via explicit arg is rejected; removed/disabled tools are gone/disabled
      assert.match(
        firstText(await c.client.callTool({ name: 'get_project_plan', arguments: { projectId: projA2 } })),
        /belongs to a different project/i
      );
      assert.match(
        firstText(await c.client.callTool({ name: 'create_project', arguments: { name: 'Nope' } })),
        /Creating new projects is disabled/i
      );
      const tools = (await c.client.listTools()).tools.map((t) => t.name);
      assert.ok(!tools.includes('list_projects'));
      assert.ok(!tools.includes('switch_project'));
      assert.match(
        firstText(await c.client.callTool({ name: 'get_project_plan', arguments: { projectId: '!!!' } })),
        /Invalid projectId format/i
      );

      // Session mode via tool parameter on an unscoped connection
      const u = await connect();
      const viaParam = JSON.parse(firstText(await u.client.callTool({ name: 'get_project_plan', arguments: { sessionId: sessA.sessionId } }))) as { mode: string; projectId: string };
      assert.equal(viaParam.mode, 'session');
      assert.equal(viaParam.projectId, projA1);
      assert.match(firstText(await u.client.callTool({ name: 'get_project_plan', arguments: {} })), /Missing sessionId or projectId/);
      await u.close();
      await c.close();
    }

    // ---- MCP in PROJECT mode: full access, no user context ----
    {
      const c = await connect({ projectId: projA1 });
      const plan = JSON.parse(firstText(await c.client.callTool({ name: 'get_project_plan', arguments: {} }))) as {
        mode: string;
        projectId: string;
        sessionId?: string;
        userContext: null;
        blocks: Array<{ id: string }>;
        mapSnapshot?: { available: boolean };
      };
      assert.equal(plan.mode, 'project');
      assert.equal(plan.projectId, projA1);
      assert.equal(plan.sessionId, undefined);
      assert.equal(plan.userContext, null);
      assert.equal(plan.blocks.length, 1);
      assert.equal(plan.mapSnapshot?.available, false); // no user session => no drawings

      const ctxJson = JSON.parse(firstText(await c.client.callTool({ name: 'get_active_context', arguments: {} }))) as {
        orderedSelectedNodes: unknown[];
        activeBlock: unknown;
        note?: string;
      };
      assert.deepEqual(ctxJson.orderedSelectedNodes, []);
      assert.equal(ctxJson.activeBlock, null);
      assert.match(ctxJson.note ?? '', /no user session/i);

      assert.match(
        firstText(await c.client.callTool({ name: 'get_map_snapshot', arguments: {} })),
        /needs a user session/i
      );

      // can write, and the write is visible
      const created = JSON.parse(
        firstText(
          await c.client.callTool({
            name: 'create_block',
            arguments: { date: '2026-05-14', startTime: '13:00', endTime: '14:00', topic: 'Lunch', location: 'Tokyo' },
          })
        )
      ) as { created?: { id: string; topic: string }; sessionId?: string };
      assert.equal(created.created?.topic, 'Lunch');
      assert.equal(created.sessionId, undefined);
      assert.equal((await dbMod.listBlocks(projA1)).length, 2);

      // cannot reach another project, or another project's rows
      assert.match(
        firstText(await c.client.callTool({ name: 'get_project_plan', arguments: { projectId: projA2 } })),
        /scoped to project/i
      );
      assert.match(
        firstText(await c.client.callTool({ name: 'augment_block', arguments: { blockId: blkOther.id, topic: 'Hacked' } })),
        /does not belong to the accessible project/i
      );
      assert.match(
        firstText(await c.client.callTool({ name: 'delete_block', arguments: { blockId: blkOther.id } })),
        /not found in project/i
      );
      await c.close();
    }

    // malformed scope never downgrades; session+project mismatch rejected; unknown session rejected
    {
      const bad = await connect({ projectId: '!!!' });
      assert.match(firstText(await bad.client.callTool({ name: 'get_project_plan', arguments: { projectId: projA2 } })), /Invalid project scope parameter format/i);
      await bad.close();

      const mismatch = await connect({ sessionId: sessB.sessionId, projectId: projA1 });
      assert.match(firstText(await mismatch.client.callTool({ name: 'get_project_plan', arguments: {} })), /belongs to a different project/i);
      await mismatch.close();

      const gone = await connect({ sessionId: 'sess_unknown' });
      assert.match(firstText(await gone.client.callTool({ name: 'get_project_plan', arguments: {} })), /session expired or does not exist/i);
      await gone.close();
    }

    // ---- session lifetime: only browser activity renews; MCP never does ----
    {
      const expiresOf = async (id: string) =>
        Number((await dbMod.sql('SELECT expires_at FROM sessions WHERE session_id = $1', [id])).rows[0].expires_at);
      // age the session so a renewal is observable
      const aged = Date.now() + 60_000;
      await dbMod.sql('UPDATE sessions SET expires_at = $1 WHERE session_id = $2', [aged, sessB.sessionId]);

      const c = await connect({ sessionId: sessB.sessionId });
      await c.client.callTool({ name: 'get_project_plan', arguments: {} });
      await c.client.callTool({
        name: 'create_block',
        arguments: { date: '2026-05-14', startTime: '15:00', endTime: '16:00', topic: 'MCP write' },
      });
      assert.equal(await expiresOf(sessB.sessionId), aged, 'MCP calls must not extend the session');

      assert.equal((await dbMod.touchSession(sessB.sessionId)), true);
      assert.ok((await expiresOf(sessB.sessionId)) > aged + 24 * 3600 * 1000, 'browser activity extends the session');

      // expired session: MCP gets a clear error, touch refuses to resurrect it
      await dbMod.sql('UPDATE sessions SET expires_at = $1 WHERE session_id = $2', [Date.now() - 1000, sessB.sessionId]);
      assert.equal((await dbMod.getSession(sessB.sessionId)), null);
      assert.equal((await dbMod.touchSession(sessB.sessionId)), false);
      assert.match(firstText(await c.client.callTool({ name: 'get_project_plan', arguments: {} })), /session expired or does not exist/i);
      await c.close();

      // purge removes expired sessions (and their snapshots) but never projects
      assert.ok((await dbMod.purgeExpiredSessions()) >= 1);
      assert.equal((await dbMod.getSessionMapSnapshot(sessB.sessionId)), null);
      assert.ok((await dbMod.getProject(projA2)));
    }

    // ---- deleting a block prunes it from EVERY session of the project ----
    (await dbMod.deleteBlock(blkA.id));
    assert.deepEqual((await dbMod.getSession(sessA.sessionId))?.selectedNodes, [`hotel:${hotelA.id}`]);
    assert.equal((await dbMod.getSession(sessA.sessionId))?.activeBlockId, null);
    assert.deepEqual((await dbMod.getSession(sessA2.sessionId))?.selectedNodes, []);

    // ---- snapshot payload is per session ----
    const snap = (await dbMod.getSnapshot(sessA.sessionId));
    assert.equal(snap.project.id, projA1);
    assert.equal(snap.session.sessionId, sessA.sessionId);

    // ---- undo / redo still works ----
    const vers = (await dbMod.listProjectVersions(projA1));
    assert.ok(vers.length >= 2);
    const undoRes = (await dbMod.restoreProjectVersion(projA1, vers[vers.length - 1].id, 'user', 'undo'));
    assert.equal(undoRes.newVersion.action, 'undo');
    assert.deepEqual((await dbMod.getSession(sessA.sessionId))?.selectedNodes, []); // plan reset clears selections

    // ---- deleting a project cascades to its sessions and snapshots ----
    assert.equal((await dbMod.deleteProject(projA1)), true);
    assert.equal((await dbMod.getSession(sessA.sessionId)), null);
    assert.equal((await dbMod.getSessionMapSnapshot(sessA.sessionId)), null);
    assert.equal((await dbMod.deleteProject(projA1)), false);
  } finally {
    await dbMod.close();
  }
});

test('Version diff: key order inside places does not count as a change; truncation never splits an emoji', () => {
  const mk = (places: unknown, notes = ''): TripBlock => ({
    id: 'b', projectId: 'p', kind: 'activity', startUtc: 1, endUtc: 2, topic: 't', location: '', address: '', lat: null, lng: null,
    category: 'activity', travelMode: 'transit', durationText: '', costEstimate: '', notes, places: places as TripBlock['places'],
    updatedBy: 'user', createdAt: '', updatedAt: '',
  });
  const snap = (b: TripBlock): ProjectVersionSnapshot => ({ project: { name: 'n', description: '', homeTimezone: 'Asia/Tokyo', dates: [] }, blocks: [b], hotels: [] });
  const a = { id: 'x', type: 'cafe', title: 'Coffee', address: '', lat: null, lng: null };
  const reordered = { lng: null, lat: null, address: '', title: 'Coffee', type: 'cafe', id: 'x' }; // what JSONB hands back
  const same = computeVersionDiff(snap(mk([a])), snap(mk([reordered])));
  assert.equal(same.modifiedCount, 0);

  // 89 characters then an emoji: a UTF-16 cut would leave half of it behind
  const diff = computeVersionDiff(snap(mk([], '')), snap(mk([], `${'a'.repeat(89)}😀 more text`)));
  const after = JSON.stringify(diff);
  assert.ok(!/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/i.test(after), 'no lone surrogate in the stored diff');
});
