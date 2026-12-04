import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
    sessionId: 'sess_test',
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

test('Session map snapshots persist per-project drawings, enforce PNG/JPEG/size validation, cascade on delete, and serve MCP get_map_snapshot', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tripcanvas-snapshot-test-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;

  const dbMod = await import('./db.js');
  const mcpMod = await import('./mcp.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

  try {
    const sessA = dbMod.ensureSession('sess_map_alpha');
    const sessB = dbMod.ensureSession('sess_map_beta');
    const projA1 = sessA.activeProjectId;
    const projA2 = dbMod.createProject(sessA.sessionId, {
      name: 'Kyoto Extension',
      switchTo: false,
    }).id;

    assert.equal(dbMod.getSessionMapSnapshot(sessA.sessionId, projA1), null);

    // 1x1 transparent PNG base64
    const tinyPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    const saved = dbMod.upsertSessionMapSnapshot(sessA.sessionId, {
      projectId: projA1,
      imageBase64: `data:image/png;base64,${tinyPngB64}`,
      width: 800,
      height: 600,
      zoom: 13,
      center: { lat: 35.6812, lng: 139.7671 },
      bounds: { north: 35.75, south: 35.61, east: 139.85, west: 139.68 },
      drawings: [
        {
          id: 'stroke_valid',
          color: '#2563eb',
          points: [
            [35.6812, 139.7671],
            [35.6912, 139.7771],
            [999, 999], // out-of-range point must be stripped
          ],
        },
        {
          id: 'stroke_bad_color',
          color: 'javascript:alert(1)',
          points: [
            [35.68, 139.76],
            [35.69, 139.77],
          ],
        },
        {
          id: 'stroke_single_pt_dropped',
          color: '#ef4444',
          points: [[35.68, 139.76]],
        },
      ],
    });

    assert.equal(saved.imageBase64, tinyPngB64);
    assert.equal(saved.drawings.length, 2);
    assert.equal(saved.drawings[0].id, 'stroke_valid');
    assert.equal(saved.drawings[0].points.length, 2);
    assert.equal(saved.drawings[1].color, '#ef4444'); // sanitized fallback

    // Per-project snapshot isolation within same session (also verifies JPEG snapshot support!)
    const tinyJpegB64 = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
    ]).toString('base64');

    const savedA2 = dbMod.upsertSessionMapSnapshot(sessA.sessionId, {
      projectId: projA2,
      imageBase64: `data:image/jpeg;base64,${tinyJpegB64}`,
      width: 640,
      height: 480,
      zoom: 11,
      center: { lat: 35.0116, lng: 135.7681 },
      bounds: { north: 35.08, south: 34.95, east: 135.85, west: 135.7 },
      drawings: [
        {
          id: 'kyoto_stroke',
          color: '#d97706',
          points: [
            [35.01, 135.76],
            [35.02, 135.77],
          ],
        },
      ],
    });
    assert.equal(savedA2.mimeType, 'image/jpeg');

    const fetchedA1 = dbMod.getSessionMapSnapshot(sessA.sessionId, projA1);
    const fetchedA2 = dbMod.getSessionMapSnapshot(sessA.sessionId, projA2);
    assert.ok(fetchedA1 && fetchedA2);
    assert.equal(fetchedA1.mimeType, 'image/png');
    assert.equal(fetchedA2.mimeType, 'image/jpeg');
    assert.equal(fetchedA1.drawings.length, 2);
    assert.equal(fetchedA2.drawings.length, 1);
    assert.equal(fetchedA2.drawings[0].id, 'kyoto_stroke');
    assert.equal(dbMod.getSessionMapSnapshot(sessB.sessionId), null);

    // MCP end-to-end verification of get_active_context & get_map_snapshot
    const mcpServer = mcpMod.createTripPlannerMcpServer(sessA.sessionId);
    const mcpClient = new Client({ name: 'verify-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    const ctxRes = await mcpClient.callTool({ name: 'get_active_context', arguments: {} });
    const ctxText = (ctxRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}';
    const ctxJson = JSON.parse(ctxText) as {
      mapSnapshot?: { available: boolean; drawingCount: number; hint: string };
    };
    assert.equal(ctxJson.mapSnapshot?.available, true);
    assert.equal(ctxJson.mapSnapshot?.drawingCount, 2);
    assert.match(ctxJson.mapSnapshot?.hint ?? '', /get_map_snapshot/);

    const snapRes = await mcpClient.callTool({ name: 'get_map_snapshot', arguments: {} });
    const parts = snapRes.content as Array<{
      type: string;
      mimeType?: string;
      data?: string;
      text?: string;
    }>;
    assert.equal(parts.length, 2);
    assert.equal(parts[0].type, 'image');
    assert.equal(parts[0].mimeType, 'image/png');
    assert.equal(parts[0].data, tinyPngB64);
    const snapMeta = JSON.parse(parts[1].text ?? '{}') as {
      projectId: string;
      drawingCount: number;
      drawingsBoundingBox: { north: number; south: number; east: number; west: number } | null;
      visibleStopsInViewport: unknown[];
      collaborationNote: string;
    };
    assert.equal(snapMeta.projectId, projA1);
    assert.equal(snapMeta.drawingCount, 2);
    assert.ok(snapMeta.drawingsBoundingBox);
    assert.ok(Array.isArray(snapMeta.visibleStopsInViewport));
    assert.match(snapMeta.collaborationNote, /interactive/i);

    await Promise.all([mcpClient.close(), mcpServer.close()]);

    // Verify Session-Scoped mode strictly limits agent to the active project (hides projA2)
    {
      const sessServer = mcpMod.createTripPlannerMcpServer({ sessionId: sessA.sessionId });
      const sessClient = new Client({ name: 'verify-session-scope', version: '1.0.0' });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      await Promise.all([sessServer.connect(sT), sessClient.connect(cT)]);

      const infoRes = await sessClient.callTool({ name: 'get_session_info', arguments: {} });
      const infoJson = JSON.parse(
        (infoRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}'
      ) as { mode: string; scopedSessionId: string; scopedProjectId: string | null };
      assert.equal(infoJson.mode, 'session-active-project');
      assert.equal(infoJson.scopedSessionId, sessA.sessionId);
      assert.equal(infoJson.scopedProjectId, null);

      const listRes = await sessClient.callTool({ name: 'list_projects', arguments: {} });
      const listJson = JSON.parse(
        (listRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}'
      ) as { projects: Array<{ id: string }> };
      assert.equal(listJson.projects.length, 1);
      assert.equal(listJson.projects[0].id, projA1);

      // Attempting to read inactive projA2 while session is on projA1 must be rejected
      const otherPlanRes = await sessClient.callTool({
        name: 'get_project_plan',
        arguments: { projectId: projA2 },
      });
      const otherPlanText =
        (otherPlanRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
      assert.match(otherPlanText, /limited to the project the user is currently working on/i);

      // switch_project & create_project must be rejected
      const switchRes = await sessClient.callTool({
        name: 'switch_project',
        arguments: { projectId: projA2 },
      });
      assert.match(
        (switchRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '',
        /Switching projects is disabled/i
      );
      const createProjRes = await sessClient.callTool({
        name: 'create_project',
        arguments: { name: 'Unauthorized Trip' },
      });
      assert.match(
        (createProjRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '',
        /Creating new projects is disabled/i
      );

      // Malformed projectId parameter must be explicitly rejected, never silently ignored
      const badProjArg = await sessClient.callTool({
        name: 'get_project_plan',
        arguments: { projectId: '!!!' },
      });
      assert.match(
        (badProjArg.content as Array<{ type: string; text?: string }>)[0]?.text ?? '',
        /Invalid projectId format/i
      );

      await Promise.all([sessClient.close(), sessServer.close()]);
    }

    // Verify Project-Direct Mode works WITHOUT sessionId, blocks sessionId oracle, and isolates cross-project blocks/hotels
    {
      const seededA1Block = dbMod.createBlock({
        projectId: projA1,
        kind: 'activity',
        startUtc: zonedLocalToUtcMs('2026-05-14', 540, 'Asia/Tokyo'),
        endUtc: zonedLocalToUtcMs('2026-05-14', 660, 'Asia/Tokyo'),
        topic: 'Tokyo Seed Stop',
      });
      const seededA1Hotel = dbMod.upsertDayHotel({
        projectId: projA1,
        slot: 'start',
        localDate: '2026-05-14',
        localTimezone: 'Asia/Tokyo',
        localTime: '08:30',
        name: 'Tokyo Seed Hotel',
      });
      const projA1Versions = dbMod.listProjectVersions(projA1);
      const projA1BlockId = seededA1Block.id;
      const projA1HotelId = seededA1Hotel.id;

      const projServer = mcpMod.createTripPlannerMcpServer({ projectId: projA2 });
      const projClient = new Client({ name: 'verify-project-direct', version: '1.0.0' });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      await Promise.all([projServer.connect(sT), projClient.connect(cT)]);

      const infoRes = await projClient.callTool({ name: 'get_session_info', arguments: {} });
      const infoJson = JSON.parse(
        (infoRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}'
      ) as { mode: string; scopedProjectId: string; scopedSessionId: string | null };
      assert.equal(infoJson.mode, 'project-direct');
      assert.equal(infoJson.scopedProjectId, projA2);
      assert.equal(infoJson.scopedSessionId, null);

      const planRes = await projClient.callTool({ name: 'get_project_plan', arguments: {} });
      const planText = (planRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}';
      const planJson = JSON.parse(planText) as {
        mode: string;
        projectId: string;
        sessionId?: string;
        project: { id: string; sessionId?: string };
        mapSnapshot?: { available: boolean; drawingCount: number };
      };
      assert.equal(planJson.mode, 'project-direct');
      assert.equal(planJson.projectId, projA2);
      assert.equal(planJson.sessionId, undefined);
      assert.equal(planJson.project.sessionId, undefined);
      assert.equal(planJson.mapSnapshot?.available, true);
      assert.equal(planJson.mapSnapshot?.drawingCount, 1);

      // Passing ANY sessionId (even the real owner!) in pure Project-Direct mode is uniformly rejected (no oracle)
      const oracleRes = await projClient.callTool({
        name: 'get_project_plan',
        arguments: { sessionId: sessA.sessionId },
      });
      assert.match(
        (oracleRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '',
        /sessionId parameter is not accepted in Project-Direct mode/i
      );

      // Session context resource is disabled in pure Project-Direct mode
      const resRead = await projClient.readResource({
        uri: `trip://sessions/${sessA.sessionId}/context`,
      });
      assert.match(
        String((resRead.contents[0] as { text?: string })?.text ?? ''),
        /disabled in Project-Direct mode/i
      );

      // Cross-project block/hotel/version mutations must be rejected
      if (projA1BlockId) {
        const augDenied = await projClient.callTool({
          name: 'augment_block',
          arguments: { blockId: projA1BlockId, topic: 'Hacked' },
        });
        assert.match(
          (augDenied.content as Array<{ type: string; text?: string }>)[0]?.text ?? '',
          /does not belong to the accessible project/i
        );
        const delDenied = await projClient.callTool({
          name: 'delete_block',
          arguments: { blockId: projA1BlockId },
        });
        assert.match(
          (delDenied.content as Array<{ type: string; text?: string }>)[0]?.text ?? '',
          /not found in project/i
        );
      }
      if (projA1HotelId) {
        const htlDenied = await projClient.callTool({
          name: 'remove_day_hotel',
          arguments: { hotelId: projA1HotelId },
        });
        assert.match(
          (htlDenied.content as Array<{ type: string; text?: string }>)[0]?.text ?? '',
          /not found in project/i
        );
      }
      if (projA1Versions[0]) {
        const verDenied = await projClient.callTool({
          name: 'restore_project_version',
          arguments: { versionId: projA1Versions[0].id },
        });
        assert.match(
          (verDenied.content as Array<{ type: string; text?: string }>)[0]?.text ?? '',
          /not found for project/i
        );
      }

      // Can create block & read map snapshot directly on projA2 without sessionId
      const createdRes = await projClient.callTool({
        name: 'create_block',
        arguments: {
          date: '2026-05-14',
          startTime: '10:00',
          endTime: '11:30',
          topic: 'Kiyomizu-dera',
          location: 'Kyoto',
        },
      });
      const createdJson = JSON.parse(
        (createdRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}'
      ) as { created?: { id: string; topic: string }; sessionId?: string };
      assert.equal(createdJson.created?.topic, 'Kiyomizu-dera');
      assert.equal(createdJson.sessionId, undefined);

      // Session-scoped server on sessA (active=projA1) must NOT be able to mutate projA2's newly created block
      if (createdJson.created?.id) {
        const sessServer2 = mcpMod.createTripPlannerMcpServer({ sessionId: sessA.sessionId });
        const sessClient2 = new Client({ name: 'verify-cross-proj-block', version: '1.0.0' });
        const [c2, s2] = InMemoryTransport.createLinkedPair();
        await Promise.all([sessServer2.connect(s2), sessClient2.connect(c2)]);
        const crossDel = await sessClient2.callTool({
          name: 'delete_block',
          arguments: { blockId: createdJson.created.id },
        });
        assert.match(
          (crossDel.content as Array<{ type: string; text?: string }>)[0]?.text ?? '',
          /not found in project/i
        );
        await Promise.all([sessClient2.close(), sessServer2.close()]);
      }

      const directSnapRes = await projClient.callTool({
        name: 'get_map_snapshot',
        arguments: {},
      });
      const directParts = directSnapRes.content as Array<{
        type: string;
        mimeType?: string;
        text?: string;
      }>;
      assert.equal(directParts.length, 2);
      assert.equal(directParts[0].type, 'image');
      assert.equal(directParts[0].mimeType, 'image/jpeg');
      const directMeta = JSON.parse(directParts[1].text ?? '{}') as { mimeType?: string };
      assert.equal(directMeta.mimeType, 'image/jpeg');
      assert.match(directParts[1].text ?? '', /kyoto_stroke/);

      // Cannot target projA1 from projA2-scoped server
      const deniedRes = await projClient.callTool({
        name: 'get_project_plan',
        arguments: { projectId: projA1 },
      });
      assert.match(
        (deniedRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '',
        /scoped to project/i
      );

      // Verify Undo & Redo version actions on projA2
      const vers = dbMod.listProjectVersions(projA2);
      assert.ok(vers.length >= 2);
      const oldestVer = vers[vers.length - 1];
      const latestBeforeUndo = vers[0];
      const undoRes = dbMod.restoreProjectVersion(projA2, oldestVer.id, 'user', 'undo');
      assert.equal(undoRes.newVersion.action, 'undo');
      assert.match(undoRes.newVersion.summary, /^Undid to v/);
      const redoRes = dbMod.restoreProjectVersion(projA2, latestBeforeUndo.id, 'user', 'redo');
      assert.equal(redoRes.newVersion.action, 'redo');
      assert.match(redoRes.newVersion.summary, /^Redid to v/);

      await Promise.all([projClient.close(), projServer.close()]);
    }

    // Malformed scope params must never downgrade to unscoped mode
    {
      const badScopeServer = mcpMod.createTripPlannerMcpServer({ projectId: '!!!' });
      const badScopeClient = new Client({ name: 'verify-bad-scope', version: '1.0.0' });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      await Promise.all([badScopeServer.connect(sT), badScopeClient.connect(cT)]);

      const res = await badScopeClient.callTool({
        name: 'get_project_plan',
        arguments: { projectId: projA2 },
      });
      assert.match(
        (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? '',
        /Invalid project scope parameter format/i
      );
      await Promise.all([badScopeClient.close(), badScopeServer.close()]);
    }

    // Dual scope { sessionId, projectId } enforces ownership match
    {
      const mismatchServer = mcpMod.createTripPlannerMcpServer({
        sessionId: sessB.sessionId,
        projectId: projA2,
      });
      const mismatchClient = new Client({ name: 'verify-dual-mismatch', version: '1.0.0' });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      await Promise.all([mismatchServer.connect(sT), mismatchClient.connect(cT)]);

      const res = await mismatchClient.callTool({ name: 'get_project_plan', arguments: {} });
      assert.match(
        (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? '',
        /does not belong to session/i
      );
      await Promise.all([mismatchClient.close(), mismatchServer.close()]);
    }

    // Unscoped server also supports passing projectId directly without sessionId
    {
      const unscopedServer = mcpMod.createTripPlannerMcpServer();
      const unscopedClient = new Client({ name: 'verify-unscoped', version: '1.0.0' });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      await Promise.all([unscopedServer.connect(sT), unscopedClient.connect(cT)]);

      const directRes = await unscopedClient.callTool({
        name: 'get_project_plan',
        arguments: { projectId: projA2 },
      });
      const directJson = JSON.parse(
        (directRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}'
      ) as { mode: string; projectId: string; sessionId?: string };
      assert.equal(directJson.mode, 'project-direct');
      assert.equal(directJson.projectId, projA2);
      assert.equal(directJson.sessionId, undefined);

      await Promise.all([unscopedClient.close(), unscopedServer.close()]);
    }

    // Updating snapshot to clear drawings to []
    const cleared = dbMod.upsertSessionMapSnapshot(sessA.sessionId, {
      projectId: projA1,
      imageBase64: tinyPngB64,
      width: 800,
      height: 600,
      zoom: 13,
      center: { lat: 35.6812, lng: 139.7671 },
      bounds: { north: 35.75, south: 35.61, east: 139.85, west: 139.68 },
      drawings: [],
    });
    assert.equal(cleared.drawings.length, 0);

    // Deleting projA2 cascades and removes its snapshot without touching projA1
    assert.equal(dbMod.deleteProject(sessA.sessionId, projA2), true);
    assert.equal(dbMod.getSessionMapSnapshot(sessA.sessionId, projA2), null);
    assert.ok(dbMod.getSessionMapSnapshot(sessA.sessionId, projA1));

    // Cross-session project injection must throw
    assert.throws(
      () =>
        dbMod.upsertSessionMapSnapshot(sessB.sessionId, {
          projectId: projA1,
          imageBase64: tinyPngB64,
          width: 400,
          height: 300,
          zoom: 12,
          center: { lat: 35.68, lng: 139.76 },
          bounds: { north: 35.75, south: 35.61, east: 139.85, west: 139.68 },
          drawings: [],
        }),
      /Project not found in this session/
    );

    // Non-PNG base64 payload must throw (magic bytes validation)
    assert.throws(
      () =>
        dbMod.upsertSessionMapSnapshot(sessA.sessionId, {
          projectId: projA1,
          imageBase64: Buffer.from('not-a-png-file').toString('base64'),
          width: 400,
          height: 300,
          zoom: 12,
          center: { lat: 35.68, lng: 139.76 },
          bounds: { north: 35.75, south: 35.61, east: 139.85, west: 139.68 },
          drawings: [],
        }),
      /Invalid or oversized PNG\/JPEG snapshot payload/
    );

    // Oversized base64 payload must throw
    assert.throws(
      () =>
        dbMod.upsertSessionMapSnapshot(sessA.sessionId, {
          projectId: projA1,
          imageBase64: `${tinyPngB64}${'A'.repeat(4_000_000)}`,
          width: 400,
          height: 300,
          zoom: 12,
          center: { lat: 35.68, lng: 139.76 },
          bounds: { north: 35.75, south: 35.61, east: 139.85, west: 139.68 },
          drawings: [],
        }),
      /Invalid or oversized PNG\/JPEG snapshot payload/
    );

    // Non-number coordinate must throw instead of coercing null to 0
    assert.throws(
      () =>
        dbMod.upsertSessionMapSnapshot(sessA.sessionId, {
          projectId: projA1,
          imageBase64: tinyPngB64,
          width: 400,
          height: 300,
          zoom: 12,
          center: { lat: null as unknown as number, lng: 139.76 },
          bounds: { north: 35.75, south: 35.61, east: 139.85, west: 139.68 },
          drawings: [],
        }),
      /Invalid center\.lat/
    );
  } finally {
    dbMod.closeDatabase();
    if (prevDataDir === undefined) {
      delete process.env.DATA_DIR;
    } else {
      process.env.DATA_DIR = prevDataDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
