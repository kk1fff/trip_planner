import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  createBlock,
  createProject,
  deleteBlock,
  deleteDayHotel,
  ensureBaselineVersion,
  ensureSession,
  getBlock,
  getHotel,
  getProject,
  getSessionMapSnapshot,
  listBlocks,
  listHotels,
  listProjectVersions,
  listProjects,
  recordProjectVersion,
  replaceProjectPlan,
  restoreProjectVersion,
  sanitizeSessionId,
  updateBlock,
  updateSessionState,
  upsertDayHotel,
} from './db.js';
import { broadcastSessionUpdate } from './events.js';
import {
  ISO_DATE_RE,
  addDaysIso,
  buildGoogleMapsDirectionsUrl,
  buildGoogleMapsPlaceUrl,
  formatMinutes,
  normalizeTimezone,
  parseTimeToMinutes,
  resolveTransitionEndpoints,
  utcMsToZonedParts,
  zonedLocalToUtcMs,
} from '../shared/timezone.js';
import type {
  BlockCategory,
  BlockKind,
  DayHotel,
  HotelSlot,
  Project,
  TravelMode,
  TripBlock,
} from '../shared/types.js';

const CATEGORY_ENUM = z.enum(['sightseeing', 'food', 'activity', 'hotel', 'other']);
const TRAVEL_MODE_ENUM = z.enum(['transit', 'walking', 'driving', 'bicycling']);
const BLOCK_KIND_ENUM = z.enum(['activity', 'transition']);
const HOTEL_SLOT_ENUM = z.enum(['start', 'end']);
const ISO_DATE_SCHEMA = z.string().regex(ISO_DATE_RE, 'Expected date in YYYY-MM-DD format');

function jsonText(data: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

/**
 * Enforces strict multi-user session isolation:
 * - If the MCP connection is pinned to a scoped `defaultSessionId` (via `/mcp?session=<key>` or `X-Session-Id`),
 *   reject any attempt to target a different session.
 * - If unscoped, require an explicit `sessionId` parameter (never silently fall back to another user's session).
 */
function resolveTargetSessionId(
  explicitSessionId?: string,
  defaultSessionId?: string
): { sessionId: string } | { error: string } {
  const scoped = defaultSessionId?.trim() ? sanitizeSessionId(defaultSessionId) : null;
  const explicit = explicitSessionId?.trim() ? sanitizeSessionId(explicitSessionId) : null;

  if (scoped) {
    if (explicit && explicit !== scoped) {
      return {
        error: `This MCP connection is scoped to session "${scoped}" and cannot access session "${explicit}".`,
      };
    }
    return { sessionId: scoped };
  }

  if (explicit) {
    return { sessionId: explicit };
  }

  return {
    error:
      'Missing sessionId. Ask the user to copy their Session Key from the TripCanvas header and pass it as `sessionId` (or connect using `/mcp?session=<key>`).',
  };
}

function formatBlockForAgent(
  project: Project,
  blocks: TripBlock[],
  hotels: DayHotel[],
  block: TripBlock,
  displayTz: string
) {
  const startDisp = utcMsToZonedParts(block.startUtc, displayTz);
  const endDisp = utcMsToZonedParts(block.endUtc, displayTz);
  const startHome = utcMsToZonedParts(block.startUtc, project.homeTimezone);
  const endHome = utcMsToZonedParts(block.endUtc, project.homeTimezone);

  if (block.kind === 'transition') {
    const { from, to } = resolveTransitionEndpoints(project, blocks, hotels, block);
    const gmapsUrl =
      from.location && to.location
        ? buildGoogleMapsDirectionsUrl({
            origin: from.location,
            destination: to.location,
            mode: block.travelMode,
          })
        : null;
    return {
      id: block.id,
      kind: 'transition',
      date: startDisp.dateStr,
      startTime: formatMinutes(startDisp.minutes),
      endTime: formatMinutes(endDisp.minutes),
      displayTimezone: displayTz,
      homeDate: startHome.dateStr,
      homeStartTime: formatMinutes(startHome.minutes),
      homeEndTime: formatMinutes(endHome.minutes),
      topic: block.topic,
      from,
      to,
      travelMode: block.travelMode,
      durationText: block.durationText,
      costEstimate: block.costEstimate,
      notes: block.notes,
      googleMapsRouteUrl: gmapsUrl,
      updatedBy: block.updatedBy,
    };
  }

  const placeQuery =
    block.address ||
    block.location ||
    (block.lat !== null && block.lng !== null ? `${block.lat},${block.lng}` : '');

  return {
    id: block.id,
    kind: 'activity',
    date: startDisp.dateStr,
    startTime: formatMinutes(startDisp.minutes),
    endTime: formatMinutes(endDisp.minutes),
    displayTimezone: displayTz,
    homeDate: startHome.dateStr,
    homeStartTime: formatMinutes(startHome.minutes),
    homeEndTime: formatMinutes(endHome.minutes),
    topic: block.topic,
    location: block.location,
    address: block.address,
    lat: block.lat,
    lng: block.lng,
    category: block.category,
    notes: block.notes,
    googleMapsUrl: placeQuery ? buildGoogleMapsPlaceUrl(placeQuery) : null,
    updatedBy: block.updatedBy,
  };
}

function parseBlockTimingToUtc(args: {
  date: string;
  startTime: string;
  endTime: string;
  endDate?: string;
  timezone: string;
}): { startUtc: number; endUtc: number } {
  const sMin = parseTimeToMinutes(args.startTime);
  const eMin = parseTimeToMinutes(args.endTime);
  const startUtc = zonedLocalToUtcMs(args.date, sMin, args.timezone);
  let endDate = args.endDate ?? args.date;
  if (!args.endDate && eMin <= sMin) {
    endDate = addDaysIso(args.date, 1);
  }
  const endUtc = zonedLocalToUtcMs(endDate, eMin, args.timezone);
  return { startUtc, endUtc };
}

export function createTripPlannerMcpServer(defaultSessionId?: string): McpServer {
  const scopedSessionId = defaultSessionId?.trim()
    ? sanitizeSessionId(defaultSessionId)
    : undefined;

  const server = new McpServer(
    {
      name: 'trip-planner-mcp',
      version: '2.0.0',
    },
    {
      instructions: [
        'You are connected to TripCanvas, a multi-user web-based Trip Planner.',
        'Workflow guidelines:',
        '1. Multi-user sessions: Each browser user has a unique Session Key (e.g., "sess_..."). Pass that `sessionId` to tools whenever the user gives it to you (or connect via `/mcp?session=<key>`).',
        '2. Always call `get_active_context` first when the user refers to "my selected block", "these selected places", "this transition", or "my current trip".',
        '3. YOU (the AI agent) are responsible for searching the web to research real places, exact addresses, accurate lat/lng coordinates, opening hours, and detailed transit/driving/walking transition instructions.',
        '4. Ordered multi-node selection: `orderedSelectedNodes` reflects the exact order in which the user clicked blocks/hotels on the UI & map (1 -> 2 -> 3). Use that order when evaluating routes or optimizing a sequence.',
        '5. Dedicated Transition blocks (`kind: "transition"`): Transition blocks automatically pull `from` and `to` from the previous and next activity blocks (or the day Start/End hotel). Write clear, actionable transit lines, station exits, durations, and costs in transition blocks.',
        '6. Daily optional Start & End Hotels: Each day can have independent morning Start and evening End hotels with flexible departure/arrival times via `set_day_hotel`.',
        '7. Always include accurate `lat` and `lng` coordinates for activity blocks and hotels so map pins and routes render cleanly on Leaflet.',
        '8. Interactive Map Drawings & Viewport Snapshot (`get_map_snapshot`): Users can draw freehand directly on the map (circling preferred areas, marking areas to avoid, or sketching custom routes) as a direct interactive way to collaborate with you geographically. Whenever the user mentions a drawing/sketch/circled area, asks for area-based recommendations, or `get_active_context` reports `mapSnapshot.drawingCount > 0`, call `get_map_snapshot` to download the live map viewport image with their drawings and geo coordinates. You can also proactively invite the user to draw or circle regions on the map using the Draw tool to show you their geographic preferences!',
      ].join('\n'),
    }
  );

  // --- Session Info & Active Context ---

  server.tool(
    'get_session_info',
    'Inspect whether this MCP connection is pinned to a specific Session Key.',
    {},
    async () => {
      return jsonText({
        scopedSessionId: scopedSessionId ?? null,
        requiresSessionIdParam: !scopedSessionId,
      });
    }
  );

  server.tool(
    'get_active_context',
    'Read the user’s live UI state for a session: active project, active timezone, hotel timezone policy, currently focused block in editor (activity or transition), and the exact ordered list of multi-selected map nodes.',
    {
      sessionId: z
        .string()
        .optional()
        .describe('User Session Key copied from the TripCanvas UI'),
    },
    async ({ sessionId }) => {
      const resolved = resolveTargetSessionId(sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      const sess = ensureSession(sid);
      const project = getProject(sess.activeProjectId);
      if (!project) {
        return jsonText({ error: 'No active project found.', sessionId: sid });
      }
      const blocks = listBlocks(project.id);
      const hotels = listHotels(project.id);
      // Strictly resolve activeBlock within the session's active project
      const activeBlock = sess.activeBlockId
        ? blocks.find((b) => b.id === sess.activeBlockId) ?? null
        : null;

      const orderedSelectedNodes = sess.selectedNodes
        .map((key, idx) => {
          if (key.startsWith('blk:')) {
            const b = blocks.find((x) => x.id === key.slice(4));
            if (!b) return null;
            return {
              order: idx + 1,
              nodeKey: key,
              type: 'block',
              block: formatBlockForAgent(project, blocks, hotels, b, sess.displayTimezone),
            };
          }
          if (key.startsWith('hotel:')) {
            const h = hotels.find((x) => x.id === key.slice(6));
            if (!h) return null;
            return {
              order: idx + 1,
              nodeKey: key,
              type: h.slot === 'start' ? 'startHotel' : 'endHotel',
              hotel: h,
            };
          }
          return null;
        })
        .filter(Boolean);

      const locationsForGoogleMaps = orderedSelectedNodes
        .map((n) => {
          if (!n) return '';
          if (n.type === 'block' && 'block' in n && n.block) {
            return (
              ('address' in n.block && n.block.address) ||
              ('location' in n.block && n.block.location) ||
              n.block.topic
            );
          }
          if ('hotel' in n && n.hotel) {
            return n.hotel.address || n.hotel.location || n.hotel.name;
          }
          return '';
        })
        .filter(Boolean);

      const multiStopGoogleMapsUrl =
        locationsForGoogleMaps.length >= 2
          ? buildGoogleMapsDirectionsUrl({
              origin: locationsForGoogleMaps[0],
              destination: locationsForGoogleMaps[locationsForGoogleMaps.length - 1],
              waypoints: locationsForGoogleMaps.slice(1, -1),
              mode: 'transit',
            })
          : locationsForGoogleMaps.length === 1
            ? buildGoogleMapsPlaceUrl(locationsForGoogleMaps[0])
            : null;

      const rawMapSnap = getSessionMapSnapshot(sid);
      const mapSnap = rawMapSnap && rawMapSnap.projectId === project.id ? rawMapSnap : null;

      return jsonText({
        sessionId: sess.sessionId,
        displayTimezone: sess.displayTimezone,
        hotelTzPolicy: sess.hotelTzPolicy,
        activeProject: project,
        totalBlocks: blocks.length,
        totalHotels: hotels.length,
        activeBlock: activeBlock
          ? formatBlockForAgent(project, blocks, hotels, activeBlock, sess.displayTimezone)
          : null,
        orderedSelectedNodes,
        multiStopGoogleMapsUrl,
        mapSnapshot: mapSnap
          ? {
              available: true,
              updatedAt: mapSnap.updatedAt,
              zoom: mapSnap.zoom,
              center: mapSnap.center,
              bounds: mapSnap.bounds,
              drawingCount: mapSnap.drawings.length,
              hint:
                mapSnap.drawings.length > 0
                  ? `The user has ${mapSnap.drawings.length} hand-drawn stroke(s) on the map. Call get_map_snapshot to view the map image with their drawings and geo coordinates.`
                  : 'Live map viewport snapshot is available via get_map_snapshot. Map drawing is an interactive way to collaborate with the user — invite them to circle areas or sketch routes on the map when helpful.',
            }
          : {
              available: false,
              drawingCount: 0,
              hint: 'No map viewport snapshot uploaded yet. Map drawing is an interactive way to collaborate with the user — invite them to open or draw on the map.',
            },
        updatedAt: sess.updatedAt,
      });
    }
  );

  server.tool(
    'get_map_snapshot',
    'Download the user’s live map viewport as a PNG image (including visible basemap, pins, curved arrows, and any freehand drawings the user sketched on the map) plus geographic bounds, visible stops, and geo-anchored drawing coordinates. Use map drawings as an interactive way to collaborate visually with the user (e.g., understanding circled neighborhoods, sketched paths, or zones to include/avoid).',
    {
      sessionId: z
        .string()
        .optional()
        .describe('User Session Key copied from the TripCanvas UI'),
    },
    async ({ sessionId }) => {
      const resolved = resolveTargetSessionId(sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      const sess = ensureSession(sid);
      const project = getProject(sess.activeProjectId);
      const snap = getSessionMapSnapshot(sid);
      if (!snap || (project && snap.projectId !== project.id)) {
        return jsonText({
          error:
            'No live map snapshot has been uploaded for the active project yet. Ask the user to view or draw on the TripCanvas map, then call get_map_snapshot again.',
          sessionId: sid,
          activeProjectId: project?.id ?? null,
        });
      }

      const inBounds = (lat: number, lng: number) => {
        const latOk = lat >= snap.bounds.south && lat <= snap.bounds.north;
        const lngOk =
          snap.bounds.west <= snap.bounds.east
            ? lng >= snap.bounds.west && lng <= snap.bounds.east
            : lng >= snap.bounds.west || lng <= snap.bounds.east;
        return latOk && lngOk;
      };

      const blocks = project ? listBlocks(project.id) : [];
      const hotels = project ? listHotels(project.id) : [];

      const visibleStopsInViewport = [
        ...blocks
          .filter(
            (b) =>
              b.kind === 'activity' &&
              b.lat !== null &&
              b.lng !== null &&
              inBounds(b.lat, b.lng)
          )
          .map((b) => ({
            type: 'block' as const,
            id: b.id,
            topic: b.topic,
            location: b.location,
            lat: b.lat!,
            lng: b.lng!,
          })),
        ...hotels
          .filter((h) => h.lat !== null && h.lng !== null && inBounds(h.lat, h.lng))
          .map((h) => ({
            type: h.slot === 'start' ? ('startHotel' as const) : ('endHotel' as const),
            id: h.id,
            name: h.name,
            localDate: h.localDate,
            lat: h.lat!,
            lng: h.lng!,
          })),
      ];

      let dNorth = -90;
      let dSouth = 90;
      let dEast = -180;
      let dWest = 180;
      let hasDrawingPts = false;

      const drawingsSummary = snap.drawings.map((stroke) => {
        let sNorth = -90;
        let sSouth = 90;
        let sEast = -180;
        let sWest = 180;
        let sumLat = 0;
        let sumLng = 0;
        for (const [lat, lng] of stroke.points) {
          hasDrawingPts = true;
          if (lat > sNorth) sNorth = lat;
          if (lat < sSouth) sSouth = lat;
          if (lng > sEast) sEast = lng;
          if (lng < sWest) sWest = lng;
          if (lat > dNorth) dNorth = lat;
          if (lat < dSouth) dSouth = lat;
          if (lng > dEast) dEast = lng;
          if (lng < dWest) dWest = lng;
          sumLat += lat;
          sumLng += lng;
        }
        const n = stroke.points.length;
        const maxSampled = 40;
        const step = n > maxSampled ? (n - 1) / (maxSampled - 1) : 1;
        const sampledPoints: Array<[number, number]> =
          n <= maxSampled
            ? stroke.points
            : Array.from({ length: maxSampled }, (_, i) => stroke.points[Math.round(i * step)]);
        return {
          id: stroke.id,
          color: stroke.color,
          pointCount: n,
          boundingBox: { north: sNorth, south: sSouth, east: sEast, west: sWest },
          centroid: {
            lat: Number((sumLat / n).toFixed(6)),
            lng: Number((sumLng / n).toFixed(6)),
          },
          sampledPoints,
        };
      });

      return {
        content: [
          {
            type: 'image' as const,
            data: snap.imageBase64,
            mimeType: 'image/png' as const,
          },
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                sessionId: sid,
                projectId: snap.projectId,
                projectName: project?.name ?? null,
                width: snap.width,
                height: snap.height,
                zoom: snap.zoom,
                center: snap.center,
                bounds: snap.bounds,
                updatedAt: snap.updatedAt,
                drawingCount: snap.drawings.length,
                drawingsBoundingBox: hasDrawingPts
                  ? { north: dNorth, south: dSouth, east: dEast, west: dWest }
                  : null,
                drawings: drawingsSummary,
                visibleStopsInViewport,
                collaborationNote:
                  'Map drawing is an interactive way to collaborate with the user. Interpret their hand-drawn circles, highlights, or routes relative to the basemap image, visible stops, and geo coordinates, and feel free to invite them to draw or circle areas again to refine the itinerary.',
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // --- Project Tools ---

  server.tool(
    'list_projects',
    'List all trip projects inside a user session.',
    {
      sessionId: z.string().optional().describe('User Session Key'),
    },
    async ({ sessionId }) => {
      const resolved = resolveTargetSessionId(sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      const sess = ensureSession(sid);
      const projects = listProjects(sid).map((p) => ({
        ...p,
        isActive: p.id === sess.activeProjectId,
        blockCount: listBlocks(p.id).length,
      }));
      return jsonText({ sessionId: sid, activeProjectId: sess.activeProjectId, projects });
    }
  );

  server.tool(
    'create_project',
    'Create a new blank trip project in the session and optionally switch the UI to it.',
    {
      sessionId: z.string().optional().describe('User Session Key'),
      name: z.string().min(1).describe('Trip title'),
      description: z.string().optional().describe('Short trip summary'),
      homeTimezone: z
        .string()
        .optional()
        .describe('IANA timezone for trip destination, e.g. "Asia/Tokyo"'),
      startDate: ISO_DATE_SCHEMA.optional().describe('Start date YYYY-MM-DD'),
      numDays: z.number().int().min(1).max(30).optional().describe('Number of days (default 3)'),
      switchTo: z.boolean().optional().describe('Switch UI to this project (default true)'),
    },
    async (args) => {
      const resolved = resolveTargetSessionId(args.sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      ensureSession(sid);
      const project = createProject(sid, {
        name: args.name,
        description: args.description,
        homeTimezone: args.homeTimezone,
        startDate: args.startDate,
        numDays: args.numDays ?? 3,
        switchTo: args.switchTo ?? true,
        actor: 'agent',
      });
      broadcastSessionUpdate(sid, 'mcp:create_project');
      return jsonText({ sessionId: sid, created: project });
    }
  );

  server.tool(
    'switch_project',
    'Switch the active project shown in the user’s browser session.',
    {
      sessionId: z.string().optional().describe('User Session Key'),
      projectId: z.string().describe('Project ID to activate'),
    },
    async ({ sessionId, projectId }) => {
      const resolved = resolveTargetSessionId(sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      try {
        const sess = updateSessionState(sid, { activeProjectId: projectId });
        broadcastSessionUpdate(sid, 'mcp:switch_project');
        return jsonText({ session: sess, project: getProject(projectId) });
      } catch (err) {
        return jsonText({ error: (err as Error).message });
      }
    }
  );

  server.tool(
    'get_project_plan',
    'Get the complete trip plan (dates, daily Start/End hotels, activity blocks, and transition blocks with resolved From/To).',
    {
      sessionId: z.string().optional().describe('User Session Key'),
      projectId: z.string().optional().describe('Optional project ID; defaults to active project'),
    },
    async ({ sessionId, projectId }) => {
      const resolved = resolveTargetSessionId(sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      const sess = ensureSession(sid);
      const targetId = projectId ?? sess.activeProjectId;
      const project = getProject(targetId);
      if (!project || project.sessionId !== sid) {
        return jsonText({ error: `Project "${targetId}" not found in session "${sid}".` });
      }
      const blocks = listBlocks(project.id);
      const hotels = listHotels(project.id);
      return jsonText({
        sessionId: sid,
        displayTimezone: sess.displayTimezone,
        project,
        hotels,
        blocks: blocks.map((b) =>
          formatBlockForAgent(project, blocks, hotels, b, sess.displayTimezone)
        ),
      });
    }
  );

  // --- Block Tools (Activity & Transition) ---

  server.tool(
    'create_block',
    'Add a single Activity block or Transition block to the schedule.',
    {
      sessionId: z.string().optional().describe('User Session Key'),
      projectId: z.string().optional().describe('Optional project ID; defaults to active project'),
      kind: BLOCK_KIND_ENUM.optional().describe('"activity" (default) or "transition"'),
      date: ISO_DATE_SCHEMA.describe('Date in YYYY-MM-DD'),
      endDate: ISO_DATE_SCHEMA.optional().describe('Optional end date YYYY-MM-DD if crossing midnight'),
      startTime: z.string().describe('Start time in HH:MM 24h format'),
      endTime: z.string().describe('End time in HH:MM 24h format'),
      timezone: z
        .string()
        .optional()
        .describe('Optional IANA timezone for date/times; defaults to project homeTimezone'),
      topic: z.string().min(1).describe('Main topic/title'),
      location: z.string().optional().describe('Place/venue name (for activity blocks)'),
      address: z.string().optional().describe('Street address'),
      lat: z.number().min(-90).max(90).nullable().optional().describe('Latitude for Leaflet map pin'),
      lng: z
        .number()
        .min(-180)
        .max(180)
        .nullable()
        .optional()
        .describe('Longitude for Leaflet map pin'),
      category: CATEGORY_ENUM.optional().describe('Category color for activity blocks'),
      travelMode: TRAVEL_MODE_ENUM.optional().describe('Mode for transition blocks'),
      durationText: z.string().optional().describe('Duration label for transition blocks'),
      costEstimate: z.string().optional().describe('Cost estimate for transition blocks'),
      notes: z
        .string()
        .optional()
        .describe('Tips, opening hours, or step-by-step transition instructions'),
    },
    async (args) => {
      const resolved = resolveTargetSessionId(args.sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      const sess = ensureSession(sid);
      const targetId = args.projectId ?? sess.activeProjectId;
      const project = getProject(targetId);
      if (!project || project.sessionId !== sid) {
        return jsonText({ error: `Project "${targetId}" not found in session "${sid}".` });
      }
      try {
        const tz = normalizeTimezone(args.timezone, project.homeTimezone);
        const { startUtc, endUtc } = parseBlockTimingToUtc({
          date: args.date,
          endDate: args.endDate,
          startTime: args.startTime,
          endTime: args.endTime,
          timezone: tz,
        });

        ensureBaselineVersion(project.id);
        const created = createBlock({
          projectId: project.id,
          kind: (args.kind ?? 'activity') as BlockKind,
          startUtc,
          endUtc,
          topic: args.topic,
          location: args.location ?? '',
          address: args.address ?? '',
          lat: args.lat ?? null,
          lng: args.lng ?? null,
          category: (args.category ?? 'activity') as BlockCategory,
          travelMode: (args.travelMode ?? 'transit') as TravelMode,
          durationText: args.durationText ?? '',
          costEstimate: args.costEstimate ?? '',
          notes: args.notes ?? '',
          updatedBy: 'agent',
        });
        recordProjectVersion(project.id, {
          actor: 'agent',
          action: 'mcp:create_block',
        });
        broadcastSessionUpdate(sid, 'mcp:create_block');
        const blocks = listBlocks(project.id);
        const hotels = listHotels(project.id);
        return jsonText({
          sessionId: sid,
          created: formatBlockForAgent(project, blocks, hotels, created, sess.displayTimezone),
        });
      } catch (err) {
        return jsonText({ error: (err as Error).message });
      }
    }
  );

  server.tool(
    'augment_block',
    'Update or enrich an existing Activity or Transition block. If blockId is omitted, automatically targets the user’s currently focused block in the UI.',
    {
      sessionId: z.string().optional().describe('User Session Key'),
      blockId: z
        .string()
        .optional()
        .describe('Block ID to augment; omit to target activeBlockId in UI'),
      date: ISO_DATE_SCHEMA.optional().describe('Optional new date YYYY-MM-DD'),
      endDate: ISO_DATE_SCHEMA.optional().describe('Optional new end date YYYY-MM-DD'),
      startTime: z.string().optional().describe('Optional new start time HH:MM'),
      endTime: z.string().optional().describe('Optional new end time HH:MM'),
      timezone: z
        .string()
        .optional()
        .describe('Optional timezone for updated times; defaults to displayTimezone'),
      topic: z.string().optional(),
      location: z.string().optional(),
      address: z.string().optional(),
      lat: z.number().min(-90).max(90).nullable().optional(),
      lng: z.number().min(-180).max(180).nullable().optional(),
      category: CATEGORY_ENUM.optional(),
      travelMode: TRAVEL_MODE_ENUM.optional(),
      durationText: z.string().optional(),
      costEstimate: z.string().optional(),
      notes: z.string().optional().describe('Replace notes'),
      appendNotes: z
        .string()
        .optional()
        .describe('Append researched info without erasing existing notes'),
    },
    async (args) => {
      const resolved = resolveTargetSessionId(args.sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      const sess = ensureSession(sid);
      const fallbackBlockFromSelection = sess.selectedNodes
        .find((k) => k.startsWith('blk:'))
        ?.slice(4);
      const targetId = args.blockId ?? sess.activeBlockId ?? fallbackBlockFromSelection;
      if (!targetId) {
        return jsonText({
          error: 'No blockId provided and no block is currently selected in this session.',
          sessionId: sid,
        });
      }
      const current = getBlock(targetId);
      if (!current) return jsonText({ error: `Block "${targetId}" not found.` });
      const project = getProject(current.projectId);
      if (!project || project.sessionId !== sid) {
        return jsonText({ error: `Block "${targetId}" does not belong to session "${sid}".` });
      }

      try {
        let startUtc: number | undefined;
        let endUtc: number | undefined;
        if (args.date || args.startTime || args.endTime || args.endDate) {
          const tz = normalizeTimezone(args.timezone, sess.displayTimezone);
          const curStart = utcMsToZonedParts(current.startUtc, tz);
          const curEnd = utcMsToZonedParts(current.endUtc, tz);
          const computed = parseBlockTimingToUtc({
            date: args.date ?? curStart.dateStr,
            endDate: args.endDate ?? (args.date ? undefined : curEnd.dateStr),
            startTime: args.startTime ?? formatMinutes(curStart.minutes),
            endTime: args.endTime ?? formatMinutes(curEnd.minutes),
            timezone: tz,
          });
          startUtc = computed.startUtc;
          endUtc = computed.endUtc;
        }

        ensureBaselineVersion(project.id);
        const updated = updateBlock(targetId, {
          startUtc,
          endUtc,
          topic: args.topic,
          location: args.location,
          address: args.address,
          lat: args.lat,
          lng: args.lng,
          category: args.category as BlockCategory | undefined,
          travelMode: args.travelMode as TravelMode | undefined,
          durationText: args.durationText,
          costEstimate: args.costEstimate,
          notes: args.notes,
          appendNotes: args.appendNotes,
          updatedBy: 'agent',
        });

        recordProjectVersion(project.id, {
          actor: 'agent',
          action: 'mcp:augment_block',
        });
        broadcastSessionUpdate(sid, 'mcp:augment_block');
        const blocks = listBlocks(project.id);
        const hotels = listHotels(project.id);
        return jsonText({
          sessionId: sid,
          updated: updated
            ? formatBlockForAgent(project, blocks, hotels, updated, sess.displayTimezone)
            : null,
        });
      } catch (err) {
        return jsonText({ error: (err as Error).message });
      }
    }
  );

  server.tool(
    'delete_block',
    'Delete an Activity or Transition block by ID.',
    {
      sessionId: z.string().optional().describe('User Session Key'),
      blockId: z.string().describe('Block ID to delete'),
    },
    async ({ sessionId, blockId }) => {
      const resolved = resolveTargetSessionId(sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      const blk = getBlock(blockId);
      if (!blk) return jsonText({ deleted: false, error: 'Block not found' });
      const proj = getProject(blk.projectId);
      if (!proj || proj.sessionId !== sid) {
        return jsonText({ deleted: false, error: 'Block does not belong to this session' });
      }
      ensureBaselineVersion(proj.id);
      const res = deleteBlock(blockId);
      if (res.deleted) {
        recordProjectVersion(proj.id, {
          actor: 'agent',
          action: 'mcp:delete_block',
        });
        broadcastSessionUpdate(sid, 'mcp:delete_block');
      }
      return jsonText({ sessionId: sid, deleted: res.deleted, blockId });
    }
  );

  // --- Per-Day Hotel Tools ---

  server.tool(
    'set_day_hotel',
    'Set or update an optional morning Start or evening End hotel location (with optional flexible departure/arrival time) for a specific date.',
    {
      sessionId: z.string().optional().describe('User Session Key'),
      projectId: z.string().optional().describe('Optional project ID; defaults to active project'),
      slot: HOTEL_SLOT_ENUM.describe(
        '"start" (morning departure hotel) or "end" (evening arrival hotel)'
      ),
      localDate: ISO_DATE_SCHEMA.describe('Canonical destination date YYYY-MM-DD'),
      localTimezone: z
        .string()
        .optional()
        .describe('IANA timezone for this hotel; defaults to project homeTimezone'),
      localTime: z
        .string()
        .optional()
        .describe('Optional flexible departure/arrival time HH:MM, or omit/empty for flexible'),
      name: z.string().min(1).describe('Hotel or lodging name'),
      location: z.string().optional().describe('Place name for search/map'),
      address: z.string().optional().describe('Full street address'),
      lat: z.number().min(-90).max(90).nullable().optional(),
      lng: z.number().min(-180).max(180).nullable().optional(),
      notes: z.string().optional(),
    },
    async (args) => {
      const resolved = resolveTargetSessionId(args.sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      const sess = ensureSession(sid);
      const targetId = args.projectId ?? sess.activeProjectId;
      const project = getProject(targetId);
      if (!project || project.sessionId !== sid) {
        return jsonText({ error: `Project "${targetId}" not found in session "${sid}".` });
      }
      try {
        ensureBaselineVersion(project.id);
        const hotel = upsertDayHotel({
          projectId: project.id,
          slot: args.slot as HotelSlot,
          localDate: args.localDate,
          localTimezone: args.localTimezone ?? project.homeTimezone,
          localTime: args.localTime ?? '',
          name: args.name,
          location: args.location,
          address: args.address,
          lat: args.lat ?? null,
          lng: args.lng ?? null,
          notes: args.notes,
        });
        recordProjectVersion(project.id, {
          actor: 'agent',
          action: 'mcp:set_day_hotel',
        });
        broadcastSessionUpdate(sid, 'mcp:set_day_hotel');
        return jsonText({ sessionId: sid, hotel });
      } catch (err) {
        return jsonText({ error: (err as Error).message });
      }
    }
  );

  server.tool(
    'remove_day_hotel',
    'Remove a Start or End hotel entry by hotelId.',
    {
      sessionId: z.string().optional().describe('User Session Key'),
      hotelId: z.string().describe('Hotel ID to remove'),
    },
    async ({ sessionId, hotelId }) => {
      const resolved = resolveTargetSessionId(sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      const h = getHotel(hotelId);
      if (!h) return jsonText({ deleted: false, error: 'Hotel not found' });
      const proj = getProject(h.projectId);
      if (!proj || proj.sessionId !== sid) {
        return jsonText({ deleted: false, error: 'Hotel does not belong to this session' });
      }
      ensureBaselineVersion(proj.id);
      const res = deleteDayHotel(hotelId);
      if (res.deleted) {
        recordProjectVersion(proj.id, {
          actor: 'agent',
          action: 'mcp:remove_day_hotel',
        });
        broadcastSessionUpdate(sid, 'mcp:remove_day_hotel');
      }
      return jsonText({ sessionId: sid, deleted: res.deleted, hotelId });
    }
  );

  // --- Full Plan Construction ---

  server.tool(
    'build_full_plan',
    'Construct a full multi-day itinerary (dates, daily optional hotels, activity blocks, and transition blocks) from a blank project or replace an existing plan atomically.',
    {
      sessionId: z.string().optional().describe('User Session Key'),
      projectId: z.string().optional().describe('Optional project ID; defaults to active project'),
      name: z.string().optional().describe('Trip title'),
      description: z.string().optional().describe('Trip overview'),
      homeTimezone: z.string().optional().describe('Destination IANA timezone, e.g. "Asia/Tokyo"'),
      dates: z.array(ISO_DATE_SCHEMA).optional().describe('Array of YYYY-MM-DD dates for the columns'),
      clearExisting: z.boolean().optional().describe('Clear existing blocks first (default true)'),
      hotels: z
        .array(
          z.object({
            slot: HOTEL_SLOT_ENUM,
            localDate: ISO_DATE_SCHEMA,
            localTimezone: z.string().optional(),
            localTime: z.string().optional(),
            name: z.string().min(1),
            location: z.string().optional(),
            address: z.string().optional(),
            lat: z.number().min(-90).max(90).nullable().optional(),
            lng: z.number().min(-180).max(180).nullable().optional(),
            notes: z.string().optional(),
          })
        )
        .optional(),
      blocks: z
        .array(
          z.object({
            kind: BLOCK_KIND_ENUM.optional(),
            date: ISO_DATE_SCHEMA.describe('YYYY-MM-DD in homeTimezone'),
            endDate: ISO_DATE_SCHEMA.optional(),
            startTime: z.string().describe('HH:MM'),
            endTime: z.string().describe('HH:MM'),
            topic: z.string().min(1),
            location: z.string().optional(),
            address: z.string().optional(),
            lat: z.number().min(-90).max(90).nullable().optional(),
            lng: z.number().min(-180).max(180).nullable().optional(),
            category: CATEGORY_ENUM.optional(),
            travelMode: TRAVEL_MODE_ENUM.optional(),
            durationText: z.string().optional(),
            costEstimate: z.string().optional(),
            notes: z.string().optional(),
          })
        )
        .min(1),
    },
    async (args) => {
      const resolved = resolveTargetSessionId(args.sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      const sess = ensureSession(sid);
      const targetId = args.projectId ?? sess.activeProjectId;
      const existing = getProject(targetId);
      if (!existing || existing.sessionId !== sid) {
        return jsonText({ error: `Project "${targetId}" not found in session "${sid}".` });
      }
      try {
        const tz = normalizeTimezone(args.homeTimezone, existing.homeTimezone);
        const derivedDates = Array.from(
          new Set([
            ...(args.dates ?? []),
            ...args.blocks.map((b) => b.date),
            ...(args.hotels ?? []).map((h) => h.localDate),
          ])
        )
          .filter((d) => ISO_DATE_RE.test(d))
          .sort();

        const result = replaceProjectPlan(existing.id, {
          name: args.name,
          description: args.description,
          homeTimezone: tz,
          dates: derivedDates.length > 0 ? derivedDates : existing.dates,
          clearExisting: args.clearExisting ?? true,
          hotels: args.hotels,
          blocks: args.blocks.map((b) => {
            const { startUtc, endUtc } = parseBlockTimingToUtc({
              date: b.date,
              endDate: b.endDate,
              startTime: b.startTime,
              endTime: b.endTime,
              timezone: tz,
            });
            return {
              kind: (b.kind ?? 'activity') as BlockKind,
              startUtc,
              endUtc,
              topic: b.topic,
              location: b.location ?? '',
              address: b.address ?? '',
              lat: b.lat ?? null,
              lng: b.lng ?? null,
              category: (b.category ?? 'activity') as BlockCategory,
              travelMode: (b.travelMode ?? 'transit') as TravelMode,
              durationText: b.durationText ?? '',
              costEstimate: b.costEstimate ?? '',
              notes: b.notes ?? '',
            };
          }),
        });

        broadcastSessionUpdate(sid, 'mcp:build_full_plan');
        return jsonText({
          sessionId: sid,
          project: result.project,
          hotelsCreated: result.hotels.length,
          blocksCreated: result.blocks.length,
        });
      } catch (err) {
        return jsonText({ error: (err as Error).message });
      }
    }
  );

  // --- Version History Tools ---

  server.tool(
    'list_project_versions',
    'List the edit history / versions of a project, showing whether each edit was made by the human user or an MCP agent.',
    {
      sessionId: z.string().optional().describe('User Session Key'),
      projectId: z.string().optional().describe('Optional project ID; defaults to active project'),
      actor: z.enum(['user', 'agent']).optional().describe('Optional filter by actor'),
      limit: z.number().int().min(1).max(100).optional().describe('Max versions to return (default 25)'),
    },
    async (args) => {
      const resolved = resolveTargetSessionId(args.sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      const sess = ensureSession(sid);
      const targetId = args.projectId ?? sess.activeProjectId;
      const project = getProject(targetId);
      if (!project || project.sessionId !== sid) {
        return jsonText({ error: `Project "${targetId}" not found in session "${sid}".` });
      }

      const versions = listProjectVersions(project.id, {
        actor: args.actor,
        limit: args.limit ?? 25,
      });
      return jsonText({ sessionId: sid, projectId: project.id, versions });
    }
  );

  server.tool(
    'restore_project_version',
    'Non-destructively restore a project to a prior versionId (creates a new version preserving full history).',
    {
      sessionId: z.string().optional().describe('User Session Key'),
      projectId: z.string().optional().describe('Optional project ID; defaults to active project'),
      versionId: z.string().describe('Version ID from list_project_versions'),
    },
    async (args) => {
      const resolved = resolveTargetSessionId(args.sessionId, scopedSessionId);
      if ('error' in resolved) return jsonText({ error: resolved.error });
      const sid = resolved.sessionId;

      const sess = ensureSession(sid);
      const targetId = args.projectId ?? sess.activeProjectId;
      const project = getProject(targetId);
      if (!project || project.sessionId !== sid) {
        return jsonText({ error: `Project "${targetId}" not found in session "${sid}".` });
      }
      try {
        const res = restoreProjectVersion(project.id, args.versionId, 'agent');
        broadcastSessionUpdate(sid, 'mcp:restore_version');
        return jsonText({ sessionId: sid, ...res });
      } catch (err) {
        return jsonText({ error: (err as Error).message });
      }
    }
  );

  // --- Resources ---

  server.resource(
    'session-active-context',
    new ResourceTemplate('trip://sessions/{sessionId}/context', { list: undefined }),
    { description: 'Live UI context for a specific TripCanvas session key.' },
    async (uri, { sessionId }) => {
      const resolved = resolveTargetSessionId(String(sessionId), scopedSessionId);
      if ('error' in resolved) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: 'application/json',
              text: JSON.stringify({ error: resolved.error }, null, 2),
            },
          ],
        };
      }
      const sess = ensureSession(resolved.sessionId);
      const project = getProject(sess.activeProjectId);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ session: sess, activeProject: project }, null, 2),
          },
        ],
      };
    }
  );

  return server;
}
