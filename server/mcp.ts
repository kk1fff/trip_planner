import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { mintVersionToken, verifyVersionToken } from './auth.js';
import { ConflictError, NotFoundError, TodoConflictError, type Precondition, type Store } from './store/index.js';
import type { EventHub } from './events.js';
import type { StoredPresence } from './domain/presence.js';
import { composeUserLocation } from './domain/userLocation.js';
import { PHONE_GUIDANCE, PHONE_REMINDER, composeNow, composeUserView } from './domain/userContext.js';
import { buildPhoneDays } from '../shared/phoneModel.js';
import { computeNowPosition } from '../shared/tripNow.js';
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
  BlockPlace,
  DayHotel,
  HotelSlot,
  Project,
  SessionState,
  Todo,
  TravelMode,
  TripBlock,
} from '../shared/types.js';

const CATEGORY_ENUM = z.enum(['sightseeing', 'food', 'activity', 'hotel', 'other']);
const TRAVEL_MODE_ENUM = z.enum(['transit', 'walking', 'driving', 'bicycling']);
const PLACE_SCHEMA = z.object({
  id: z.string().optional().describe('Existing place id (keep to preserve identity when replacing)'),
  type: z.enum(['restaurant', 'cafe', 'shop', 'activity', 'sight', 'other']),
  title: z.string().describe('Name of the store / restaurant / thing to do'),
  address: z.string().optional(),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lng: z.number().min(-180).max(180).nullable().optional(),
});
const PLACES_DESC =
  'Mini-places to visit around this activity block (stores, restaurants, things to do), in visiting order. Rendered as a list in the editor and as small map markers when only this block is selected.';
const BLOCK_KIND_ENUM = z.enum(['activity', 'transition']);
const HOTEL_SLOT_ENUM = z.enum(['start', 'end']);
const ISO_DATE_SCHEMA = z.string().regex(ISO_DATE_RE, 'Expected date in YYYY-MM-DD format');

export interface McpServerScope {
  sessionId?: string;
  projectId?: string;
}

type AccessMode = 'project' | 'session';

interface ResolvedMcpContext {
  /**
   * 'session': a live browser session was supplied; the project is implied by the session and
   * the agent can see what the user is doing (selection, focus, map drawings).
   * 'project': only the project is known; full read/write access but NO user context.
   */
  mode: AccessMode;
  project: Project;
  session: SessionState | null;
  /** What the user's phone last reported (session mode only; null until the phone has). */
  presence: StoredPresence | null;
}

const STRICT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function parseStrictId(raw?: string | null): { value: string | null; invalid: boolean } {
  if (raw === undefined || raw === null) return { value: null, invalid: false };
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: false };
  if (!STRICT_ID_RE.test(trimmed)) return { value: null, invalid: true };
  return { value: trimmed, invalid: false };
}

function jsonText(data: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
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
    places: block.places.map((pl) => ({
      id: pl.id,
      type: pl.type,
      title: pl.title,
      address: pl.address,
      lat: pl.lat,
      lng: pl.lng,
      googleMapsUrl: buildGoogleMapsPlaceUrl(
        [pl.title, pl.address].filter(Boolean).join(' ') ||
          (pl.lat !== null && pl.lng !== null ? `${pl.lat},${pl.lng}` : '')
      ),
    })),
    googleMapsUrl: placeQuery ? buildGoogleMapsPlaceUrl(placeQuery) : null,
    updatedBy: block.updatedBy,
  };
}

/** A todo as the agent sees it; `blockTopic` is null when it is project-wide or its block is gone. */
function formatTodoForAgent(todo: Todo, blocks: TripBlock[]) {
  const block = todo.blockId ? blocks.find((b) => b.id === todo.blockId) : undefined;
  return {
    id: todo.id,
    title: todo.title,
    done: todo.done,
    blockId: block ? block.id : null,
    blockTopic: block ? block.topic : null,
    version: todo.version,
    createdBy: todo.createdBy,
    doneBy: todo.doneBy,
    doneAt: todo.doneAt,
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

export interface McpDeps {
  store: Store;
  hub: EventHub;
}

const BASE_VERSION_SCHEMA = z
  .string()
  .describe(
    'REQUIRED. The `projectVersion` token returned by get_project_plan / get_active_context (or by your previous write). Writes based on an outdated or invented token are rejected with code "conflict"; re-read and retry.'
  );

export function createTripPlannerMcpServer(
  scope: string | McpServerScope | undefined,
  deps: McpDeps
): McpServer {
  const { store, hub } = deps;
  const broadcastProjectUpdate = (projectId: string, reason: string) => {
    void hub.broadcastProjectUpdate(projectId, reason);
  };
  const normalizedScope: McpServerScope =
    typeof scope === 'string' ? { sessionId: scope } : (scope ?? {});

  const parsedScopeSession = parseStrictId(normalizedScope.sessionId);
  const parsedScopeProject = parseStrictId(normalizedScope.projectId);
  const invalidScopeError = parsedScopeSession.invalid
    ? 'Invalid session scope parameter format.'
    : parsedScopeProject.invalid
      ? 'Invalid project scope parameter format.'
      : null;

  const scopedSessionId = parsedScopeSession.value ?? undefined;
  const scopedProjectId = parsedScopeProject.value ?? undefined;

  const SESSION_GONE_ERROR =
    'That session expired or does not exist. Ask the user to open their project in TripCanvas and copy the current session id again (Agent button on the phone, Connect an agent on the desktop). You can still work on the plan without user context with the project id only: /mcp?project=<projectId>.';

  /**
   * Unified access resolver. Two modes:
   * 1. Session mode (`/mcp?session=<id>` or `sessionId` param): the session implies its project,
   *    and the agent also sees the user's live context (selection, focus, map drawings). The
   *    session stays usable until it expires, even if the browser is closed; MCP calls never
   *    extend its lifetime.
   * 2. Project mode (`/mcp?project=<id>` or `projectId` param): full access to the project but no
   *    user context.
   */
  async function resolveTargetContext(args: {
    sessionId?: string;
    projectId?: string;
  }): Promise<ResolvedMcpContext | { error: string }> {
    if (invalidScopeError) {
      return { error: invalidScopeError };
    }

    const parsedExplicitSession = parseStrictId(args.sessionId);
    if (parsedExplicitSession.invalid) {
      return { error: 'Invalid sessionId format.' };
    }
    const parsedExplicitProject = parseStrictId(args.projectId);
    if (parsedExplicitProject.invalid) {
      return { error: 'Invalid projectId format.' };
    }

    const explicitSession = parsedExplicitSession.value;
    const explicitProject = parsedExplicitProject.value;

    if (scopedSessionId && explicitSession && explicitSession !== scopedSessionId) {
      return {
        error: `This MCP connection is scoped to session "${scopedSessionId}" and cannot access session "${explicitSession}".`,
      };
    }
    if (scopedProjectId && explicitProject && explicitProject !== scopedProjectId) {
      return {
        error: `This MCP connection is scoped to project "${scopedProjectId}" and cannot access project "${explicitProject}".`,
      };
    }

    const sessionKey = scopedSessionId ?? explicitSession;
    const projectKey = scopedProjectId ?? explicitProject;

    if (sessionKey) {
      const session = await store.getSession(sessionKey);
      if (!session) return { error: SESSION_GONE_ERROR };
      if (projectKey && projectKey !== session.projectId) {
        return {
          error: `Session "${sessionKey}" belongs to a different project than "${projectKey}".`,
        };
      }
      const project = await store.getProject(session.projectId);
      if (!project) return { error: 'The project for this session no longer exists.' };
      // Lets the phone show "agent connected". Throttled in the store; never extends the session.
      if (await store.markAgentSeen(session.sessionId).catch(() => false)) {
        void hub.broadcastSessionUpdate(session.projectId, session.sessionId, 'agent:seen');
      }
      return { mode: 'session', project, session, presence: await store.getSessionPresence(session.sessionId) };
    }

    if (projectKey) {
      const project = await store.getProject(projectKey);
      if (!project) return { error: `Project "${projectKey}" not found.` };
      return { mode: 'project', project, session: null, presence: null };
    }

    return {
      error:
        'Missing sessionId or projectId. Connect with `/mcp?session=<sessionId>` (project implied, sees the user’s selection/drawings) or `/mcp?project=<projectId>` (no user context), or pass `sessionId` / `projectId` as a tool parameter.',
    };
  }

  function contextMeta(ctx: ResolvedMcpContext) {
    return ctx.session
      ? {
          mode: ctx.mode,
          sessionId: ctx.session.sessionId,
          projectId: ctx.project.id,
          // Advisory only: edits stay allowed, but the user cannot see or undo them on a phone.
          ...(ctx.presence?.presence.device === 'phone' ? { reminder: PHONE_REMINDER } : {}),
        }
      : { mode: ctx.mode, projectId: ctx.project.id, userContext: null };
  }

  async function versionToken(projectId: string): Promise<string> {
    return mintVersionToken(projectId, (await store.getCurrentVersion(projectId)) ?? 0);
  }

  /** Turns the caller's `baseVersion` token into a precondition, or an error result to return. */
  async function requireBase(
    ctx: ResolvedMcpContext,
    baseVersion: unknown
  ): Promise<{ pre: Precondition } | { fail: ReturnType<typeof jsonText> }> {
    if (typeof baseVersion !== 'string' || !baseVersion.trim()) {
      return {
        fail: jsonText({
          error:
            'baseVersion is required: call get_project_plan (or get_active_context) first and pass its projectVersion as baseVersion.',
          code: 'version_required',
          projectVersion: await versionToken(ctx.project.id),
        }),
      };
    }
    const n = verifyVersionToken(ctx.project.id, baseVersion);
    if (n === null) {
      return {
        fail: jsonText({
          error:
            'baseVersion is invalid or outdated. Re-read the project (get_project_plan) and retry with the projectVersion it returns.',
          code: 'conflict',
          projectVersion: await versionToken(ctx.project.id),
        }),
      };
    }
    return { pre: { baseVersion: n } };
  }

  function failure(err: unknown, projectId: string) {
    if (err instanceof ConflictError) {
      return jsonText({
        error: err.message,
        code: 'conflict',
        projectVersion: mintVersionToken(projectId, err.currentVersion),
      });
    }
    return jsonText({ error: (err as Error).message });
  }

  const server = new McpServer(
    {
      name: 'trip-planner-mcp',
      version: '2.1.0',
    },
    {
      instructions: [
        'You are connected to TripCanvas, a multi-user web-based Trip Planner.',
        'Workflow guidelines:',
        '1. A project is the unit of work (there are no user accounts). Two connection modes:',
        '   - Session mode (`/mcp?session=<sessionId>` or passing `sessionId`): the session implies its project and you can see what the user is doing (selection, focused block, map drawings). Sessions last about 30 days after the user last used the app; MCP calls never extend them.',
        '   - Project mode (`/mcp?project=<projectId>` or passing `projectId` without `sessionId`): full read/write access to that project, but no user context (selection/drawings are unavailable).',
        '2. Call `get_active_context` (session mode) or `get_project_plan` first when the user refers to "my selected block", "these selected places", "this transition", or "my current trip".',
        '3. YOU (the AI agent) are responsible for searching the web to research real places, exact addresses, accurate lat/lng coordinates, opening hours, and detailed transit/driving/walking transition instructions.',
        '4. Ordered multi-node selection: `orderedSelectedNodes` reflects the exact order in which the user clicked blocks/hotels on the UI & map (1 -> 2 -> 3). Use that order when evaluating routes or optimizing a sequence.',
        '5. Dedicated Transition blocks (`kind: "transition"`): Transition blocks automatically pull `from` and `to` from the previous and next activity blocks (or the day Start/End hotel). Write clear, actionable transit lines, station exits, durations, and costs in transition blocks.',
        '6. Daily optional Start & End Hotels: Each day can have independent morning Start and evening End hotels with flexible departure/arrival times via `set_day_hotel`.',
        '7. Always include accurate `lat` and `lng` coordinates for activity blocks and hotels so map pins and routes render cleanly on Leaflet.',
        '8. Interactive Map Drawings & Viewport Snapshot (`get_map_snapshot`): Users can draw freehand directly on the map (circling preferred areas, marking areas to avoid, or sketching custom routes) as a direct interactive way to collaborate with you geographically. Whenever the user mentions a drawing/sketch/circled area, asks for area-based recommendations, or `get_active_context` reports `mapSnapshot.drawingCount > 0`, call `get_map_snapshot` to download the live map viewport image with their drawings and geo coordinates. You can also proactively invite the user to draw or circle regions on the map using the Draw tool to show you their geographic preferences!',
        '9. Todos (`list_todos`, `create_todo`, `update_todo`, `set_todo_done`, `move_todo`, `delete_todo`): a project-level checklist, optionally linked to one block. Todos are informational (title only) and are NOT part of the project version/history, so they take no `baseVersion`. Instead every change to an existing todo takes that todo\'s own `version` (from `list_todos` or your last write); if someone changed it meanwhile you get code "todo_conflict" with the current todo: re-read and decide again. Todos you add show as "Added by Claude" in the UI, and ones you check off as "Done by Claude". Only add todos the user would want (bookings, reminders); do not turn every block into a todo.',
        '10. Phone sessions (`get_active_context` returns `userView`, `now`, `userLocation` and `guidance`): "what am I looking at / this one" -> `userView` (surface, day, first and last visible item, map viewport; check `stale`) and `activeBlock` / `orderedSelectedNodes` for what they tapped; "where are we / what is next / how long do I have" -> `now` and `userLocation` (check its `source`: `gps` is a measured position the user chose to share, `map` is only where they are looking, `schedule` is where the itinerary says they should be; say which you are using), which the server computes from its own clock in trip time (use it, not your own clock, and quote the trip time with the phone time in brackets when they differ). The user is on a phone and cannot edit there: you may edit, but confirm changes with them first and say what you changed afterwards; every response carries a `reminder` for phone sessions. Use `point_at` to show them which item you mean (it highlights it on their screen until they dismiss it or you call it with clear: true); `get_active_context.agentFocus` says what is highlighted now.',
      ].join('\n'),
    }
  );

  // --- Session / Scope Info & Active Context ---

  server.tool(
    'get_session_info',
    'Inspect how this MCP connection is scoped (session mode, project mode, or unscoped) and, for a session, when it expires.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in the TripCanvas UI'),
      projectId: z.string().optional().describe('Optional Project ID'),
    },
    async ({ sessionId, projectId }) => {
      if (invalidScopeError) {
        return jsonText({ error: invalidScopeError });
      }
      const scopeMode = scopedSessionId ? 'session' : scopedProjectId ? 'project' : 'unscoped';
      const ctx = await resolveTargetContext({ sessionId, projectId });
      return jsonText({
        connectionScope: scopeMode,
        scopedProjectId: scopedProjectId ?? null,
        scopedSessionId: scopedSessionId ?? null,
        resolved:
          'error' in ctx
            ? { error: ctx.error }
            : {
                ...contextMeta(ctx),
                sessionExpiresAt: ctx.session?.expiresAt ?? null,
                userLastSeenAt: ctx.session?.lastUserSeenAt ?? null,
              },
      });
    }
  );

  server.tool(
    'get_active_context',
    'Read the live context for the target project: project details, display timezone, focused block, ordered selected map nodes, and map drawing snapshot status.',
    {
      sessionId: z
        .string()
        .optional()
        .describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z
        .string()
        .optional()
        .describe('Optional Project ID (project mode: no user context)'),
    },
    async ({ sessionId, projectId }) => {
      const ctx = await resolveTargetContext({ sessionId, projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });

      const { session: sess, project } = ctx;
      const versionAtRead = await versionToken(project.id); // before the content: never newer than it
      const blocks = await store.listBlocks(project.id);
      const hotels = await store.listHotels(project.id);
      const displayTz = sess ? sess.displayTimezone : project.homeTimezone;

      const activeBlock =
        sess && sess.activeBlockId
          ? blocks.find((b) => b.id === sess.activeBlockId) ?? null
          : null;

      const orderedSelectedNodes = sess
        ? sess.selectedNodes
            .map((key, idx) => {
              if (key.startsWith('blk:')) {
                const b = blocks.find((x) => x.id === key.slice(4));
                if (!b) return null;
                return {
                  order: idx + 1,
                  nodeKey: key,
                  type: 'block',
                  block: formatBlockForAgent(project, blocks, hotels, b, displayTz),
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
            .filter(Boolean)
        : [];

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

      const mapSnap = sess ? await store.getMapSnapshot(sess.sessionId) : null;
      const todos = await store.listTodos(project.id);
      const activeBlockTodos = activeBlock
        ? todos.filter((t) => t.blockId === activeBlock.id).map((t) => formatTodoForAgent(t, blocks))
        : [];

      return jsonText({
        ...contextMeta(ctx),
        ...(sess
          ? {}
          : {
              note: 'Project mode: no user session attached, so selection, focused block and map drawings are unavailable. Use get_project_plan for the full plan, or connect with a sessionId to see what the user is doing.',
            }),
        projectVersion: versionAtRead,
        displayTimezone: displayTz,
        hotelTzPolicy: sess ? sess.hotelTzPolicy : null,
        activeProject: project,
        totalBlocks: blocks.length,
        totalHotels: hotels.length,
        activeBlock: activeBlock
          ? formatBlockForAgent(project, blocks, hotels, activeBlock, displayTz)
          : null,
        orderedSelectedNodes,
        todoCounts: { open: todos.filter((t) => !t.done).length, done: todos.filter((t) => t.done).length },
        activeBlockTodos,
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
        ...(sess
          ? (() => {
              const nowMs = Date.now();
              const days = buildPhoneDays(project, blocks, hotels);
              return {
                guidance: ctx.presence?.presence.device === 'phone' ? PHONE_GUIDANCE : undefined,
                userView: composeUserView(ctx.presence, days, nowMs),
                now: composeNow(project, days, nowMs, ctx.presence),
                // Only keys that still exist (a highlighted block may have been deleted since).
                agentFocus: sess.agentFocus
                  ? { ...sess.agentFocus, nodeKeys: sess.agentFocus.nodeKeys.filter((k) => (k.startsWith('blk:') ? blocks.some((b) => b.id === k.slice(4)) : hotels.some((h) => h.id === k.slice(6)))) }
                  : null,
                userLocation: composeUserLocation(ctx.presence, days, computeNowPosition(days, nowMs, project.homeTimezone), nowMs),
              };
            })()
          : {}),
        updatedAt: sess ? sess.updatedAt : project.updatedAt,
      });
    }
  );

  server.tool(
    'point_at',
    'Highlight items on the user\'s screen: "this is the one I mean". Session mode only (the user must have given you their session id). The highlight stays until the user dismisses it or you call point_at with clear: true; calling it again replaces the previous one; it expires by itself after 2 hours. It changes nothing in the plan.',
    {
      sessionId: z.string().optional().describe('Optional Session ID (implied by a session-scoped connection)'),
      nodeKeys: z
        .array(z.string())
        .max(10)
        .optional()
        .describe('Items to highlight: `blk:<blockId>` or `hotel:<hotelId>` (the nodeKey values in get_active_context / orderedSelectedNodes). Up to 10.'),
      message: z.string().max(200).optional().describe('A short note shown to the user next to the highlight.'),
      clear: z.boolean().optional().describe('Remove the current highlight instead.'),
    },
    async ({ sessionId, nodeKeys, message, clear }) => {
      const ctx = await resolveTargetContext({ sessionId });
      if ('error' in ctx) return jsonText({ error: ctx.error });
      if (!ctx.session) return jsonText({ error: 'point_at needs a session (the user\'s session id): there is no screen to point at in project mode.' });
      const sess = ctx.session;
      const gone = (e: unknown) => {
        if (e instanceof NotFoundError) return jsonText({ error: SESSION_GONE_ERROR });
        throw e;
      };
      if (clear) {
        try {
          await store.setAgentFocus(sess.sessionId, null);
        } catch (e) {
          return gone(e);
        }
        void hub.broadcastSessionUpdate(sess.projectId, sess.sessionId, 'agent:focus');
        return jsonText({ ...contextMeta(ctx), cleared: true });
      }
      const keys = [...new Set((nodeKeys ?? []).map((k) => k.trim()).filter(Boolean))];
      if (keys.length === 0) return jsonText({ error: 'Give at least one nodeKey, or clear: true.' });
      const [blocks, hotels] = await Promise.all([store.listBlocks(sess.projectId), store.listHotels(sess.projectId)]);
      const valid = new Set([...blocks.map((b) => `blk:${b.id}`), ...hotels.map((h) => `hotel:${h.id}`)]);
      const unknown = keys.filter((k) => !valid.has(k));
      if (unknown.length > 0) {
        return jsonText({ error: `Unknown nodeKey(s) for this project: ${unknown.join(', ')}. Use the nodeKey values from get_active_context or get_project_plan.` });
      }
      try {
        await store.setAgentFocus(sess.sessionId, { nodeKeys: keys, message: (message ?? '').trim() });
      } catch (e) {
        return gone(e);
      }
      void hub.broadcastSessionUpdate(sess.projectId, sess.sessionId, 'agent:focus');
      return jsonText({
        ...contextMeta(ctx),
        highlighted: keys,
        note: 'Shown on the user\'s screen until they dismiss it, you clear it, or 2 hours pass.',
      });
    }
  );

  server.tool(
    'get_map_snapshot',
    'Download the live map viewport for the target project as an image (JPEG/PNG including visible basemap, pins, curved arrows, and any freehand drawings the user sketched on the map) plus geographic bounds, visible stops, and geo-anchored drawing coordinates. Use map drawings as an interactive way to collaborate visually with the user.',
    {
      sessionId: z
        .string()
        .optional()
        .describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z
        .string()
        .optional()
        .describe('Optional Project ID (project mode: no user context)'),
    },
    async ({ sessionId, projectId }) => {
      const ctx = await resolveTargetContext({ sessionId, projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });

      const { project } = ctx;
      if (!ctx.session) {
        return jsonText({
          error:
            'get_map_snapshot needs a user session (map drawings belong to the user’s browser session). Reconnect with sessionId (copy it from TripCanvas) instead of projectId only.',
          ...contextMeta(ctx),
        });
      }
      const snap = await store.getMapSnapshot(ctx.session.sessionId);
      if (!snap) {
        return jsonText({
          error:
            'No live map snapshot has been uploaded for this project yet. Ask the user to view or draw on the TripCanvas map, then call get_map_snapshot again.',
          ...contextMeta(ctx),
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

      const blocks = await store.listBlocks(project.id);
      const hotels = await store.listHotels(project.id);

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
            mimeType: snap.mimeType,
          },
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ...contextMeta(ctx),
                projectName: project.name,
                mimeType: snap.mimeType,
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
    'create_project',
    'Disabled: MCP agents work inside the one project they are connected to. Ask the user to create a new project in TripCanvas.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z.string().optional().describe('Optional Project ID'),
      name: z.string().min(1).describe('Trip title'),
      description: z.string().optional().describe('Short trip summary'),
      homeTimezone: z.string().optional().describe('IANA timezone for trip destination'),
      startDate: ISO_DATE_SCHEMA.optional().describe('Start date YYYY-MM-DD'),
      numDays: z.number().int().min(1).max(30).optional().describe('Number of days (default 3)'),
    },
    async () => {
      return jsonText({
        error:
          'Creating new projects is disabled for MCP agents so access stays limited to the connected project. Ask the user to click "+ New" in TripCanvas to create a project.',
      });
    }
  );

  server.tool(
    'get_project_plan',
    'Get the complete trip plan (dates, daily Start/End hotels, activity blocks, and transition blocks with resolved From/To) for the active or direct-pinned project.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z
        .string()
        .optional()
        .describe('Optional Project ID (project mode: no user context)'),
    },
    async ({ sessionId, projectId }) => {
      const ctx = await resolveTargetContext({ sessionId, projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });

      const { session: sess, project } = ctx;
      const displayTz = sess ? sess.displayTimezone : project.homeTimezone;
      const versionAtRead = await versionToken(project.id); // before the content: never newer than it
      const blocks = await store.listBlocks(project.id);
      const hotels = await store.listHotels(project.id);
      const mapSnap = sess ? await store.getMapSnapshot(sess.sessionId) : null;
      const todos = await store.listTodos(project.id);
      return jsonText({
        ...contextMeta(ctx),
        projectVersion: versionAtRead,
        displayTimezone: displayTz,
        project,
        hotels,
        todos: todos.map((t) => formatTodoForAgent(t, blocks)),
        blocks: blocks.map((b) => formatBlockForAgent(project, blocks, hotels, b, displayTz)),
        mapSnapshot: mapSnap
          ? {
              available: true,
              updatedAt: mapSnap.updatedAt,
              zoom: mapSnap.zoom,
              drawingCount: mapSnap.drawings.length,
              hint:
                mapSnap.drawings.length > 0
                  ? `The user has ${mapSnap.drawings.length} hand-drawn stroke(s) on the map. Call get_map_snapshot to inspect the map image with their drawings.`
                  : 'Live map viewport snapshot is available via get_map_snapshot.',
            }
          : {
              available: false,
              drawingCount: 0,
              hint: 'No map viewport snapshot uploaded yet.',
            },
      });
    }
  );

  // --- Block Tools (Activity & Transition) ---

  server.tool(
    'create_block',
    'Add a single Activity block or Transition block to the target project schedule.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z
        .string()
        .optional()
        .describe('Optional Project ID (project mode: no user context)'),
      baseVersion: BASE_VERSION_SCHEMA,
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
      places: z.array(PLACE_SCHEMA).optional().describe(PLACES_DESC),
    },
    async (args) => {
      const ctx = await resolveTargetContext({ sessionId: args.sessionId, projectId: args.projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });

      const { session: sess, project } = ctx;
      const displayTz = sess ? sess.displayTimezone : project.homeTimezone;
      const base = await requireBase(ctx, args.baseVersion);
      if ('fail' in base) return base.fail;

      try {
        const tz = normalizeTimezone(args.timezone, project.homeTimezone);
        const { startUtc, endUtc } = parseBlockTimingToUtc({
          date: args.date,
          endDate: args.endDate,
          startTime: args.startTime,
          endTime: args.endTime,
          timezone: tz,
        });

        const createdRes = await store.createBlock(base.pre, project.id, {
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
          places: args.places as BlockPlace[] | undefined,
          updatedBy: 'agent',
        }, { actor: 'agent', action: 'mcp:create_block' });
        const created = createdRes.block;
        broadcastProjectUpdate(ctx.project.id, 'mcp:create_block');
        const blocks = await store.listBlocks(project.id);
        const hotels = await store.listHotels(project.id);
        return jsonText({
          ...contextMeta(ctx),
          projectVersion: mintVersionToken(project.id, createdRes.newVersion),
          created: formatBlockForAgent(project, blocks, hotels, created, displayTz),
        });
      } catch (err) {
        return failure(err, project.id);
      }
    }
  );

  server.tool(
    'augment_block',
    'Update or enrich an existing Activity or Transition block in the target project. If blockId is omitted, targets the user’s currently focused block in the UI when it belongs to this project.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z
        .string()
        .optional()
        .describe('Optional Project ID (project mode: no user context)'),
      baseVersion: BASE_VERSION_SCHEMA,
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
      places: z
        .array(PLACE_SCHEMA)
        .optional()
        .describe(`REPLACE the whole ordered places list. ${PLACES_DESC}`),
      addPlaces: z
        .array(PLACE_SCHEMA)
        .optional()
        .describe('APPEND places to the end of the existing list without touching current ones'),
    },
    async (args) => {
      const ctx = await resolveTargetContext({ sessionId: args.sessionId, projectId: args.projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });

      const { session: sess, project } = ctx;
      const displayTz = sess ? sess.displayTimezone : project.homeTimezone;
      const base = await requireBase(ctx, args.baseVersion);
      if ('fail' in base) return base.fail;

      const fallbackBlockFromSelection = sess?.selectedNodes
        .find((k) => k.startsWith('blk:'))
        ?.slice(4);
      const targetId = args.blockId ?? sess?.activeBlockId ?? fallbackBlockFromSelection;
      if (!targetId) {
        return jsonText({
          error: 'No blockId provided and no block is currently selected in this project.',
          ...contextMeta(ctx),
        });
      }
      const current = await store.getBlock(targetId);
      if (!current || current.projectId !== project.id) {
        return jsonText({
          error: `Block "${targetId}" does not belong to the accessible project "${project.id}".`,
        });
      }

      try {
        let startUtc: number | undefined;
        let endUtc: number | undefined;
        if (args.date || args.startTime || args.endTime || args.endDate) {
          const tz = normalizeTimezone(args.timezone, displayTz);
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

        const updatedRes = await store.updateBlock(base.pre, targetId, {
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
          places: args.places as BlockPlace[] | undefined,
          addPlaces: args.addPlaces as BlockPlace[] | undefined,
          updatedBy: 'agent',
        }, { actor: 'agent', action: 'mcp:augment_block' });
        const updated = updatedRes?.block ?? null;
        broadcastProjectUpdate(ctx.project.id, 'mcp:augment_block');
        const blocks = await store.listBlocks(project.id);
        const hotels = await store.listHotels(project.id);
        return jsonText({
          ...contextMeta(ctx),
          projectVersion: updatedRes
            ? mintVersionToken(project.id, updatedRes.newVersion)
            : await versionToken(project.id),
          updated: updated
            ? formatBlockForAgent(project, blocks, hotels, updated, displayTz)
            : null,
        });
      } catch (err) {
        return failure(err, project.id);
      }
    }
  );

  server.tool(
    'delete_block',
    'Delete an Activity or Transition block by ID inside the accessible project.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z.string().optional().describe('Optional Project ID (project mode: no user context)'),
      baseVersion: BASE_VERSION_SCHEMA,
      blockId: z.string().describe('Block ID to delete'),
    },
    async ({ sessionId, projectId, baseVersion, blockId }) => {
      const ctx = await resolveTargetContext({ sessionId, projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });

      const blk = await store.getBlock(blockId);
      if (!blk || blk.projectId !== ctx.project.id) {
        return jsonText({
          deleted: false,
          error: `Block "${blockId}" not found in project "${ctx.project.id}".`,
        });
      }
      const base = await requireBase(ctx, baseVersion);
      if ('fail' in base) return base.fail;
      try {
        const res = await store.deleteBlock(base.pre, blockId, { actor: 'agent', action: 'mcp:delete_block' });
        if (res) broadcastProjectUpdate(ctx.project.id, 'mcp:delete_block');
        return jsonText({
          ...contextMeta(ctx),
          projectVersion: res
            ? mintVersionToken(ctx.project.id, res.newVersion)
            : await versionToken(ctx.project.id),
          deleted: Boolean(res),
          blockId,
        });
      } catch (err) {
        return failure(err, ctx.project.id);
      }
    }
  );

  // --- Todo Tools (NOT versioned with the project: each todo has its own `version`) ---

  const TODO_VERSION_SCHEMA = z
    .number()
    .int()
    .min(1)
    .describe('REQUIRED. The todo\'s `version` from list_todos (or from your previous write to it). If it changed meanwhile you get code "todo_conflict" with the current todo.');
  const TODO_TITLE_SCHEMA = z.string().describe('Short todo title (max 200 characters). Title only: todos have no notes or due dates.');
  const TODO_BLOCK_SCHEMA = z.string().optional().describe('Block id this todo is about. Omit for a project-wide todo.');

  function todoFailure(err: unknown, blocks: TripBlock[]) {
    if (err instanceof TodoConflictError) {
      return jsonText({
        error: err.message,
        code: 'todo_conflict',
        todo: formatTodoForAgent(err.current, blocks),
      });
    }
    return jsonText({ error: (err as Error).message });
  }

  /** Resolves a todo that must belong to the target project, or an error result. */
  async function todoInContext(
    ctx: ResolvedMcpContext,
    todoId: string
  ): Promise<{ fail: ReturnType<typeof jsonText> } | { fail?: undefined; todo: Todo }> {
    const todo = await store.getTodo(todoId);
    if (!todo || todo.projectId !== ctx.project.id) {
      return { fail: jsonText({ error: `Todo "${todoId}" not found in project "${ctx.project.id}".` }) };
    }
    return { todo };
  }

  server.tool(
    'list_todos',
    'List the project\'s todos in display order, each with its `version`, optional linked block and who created / completed it. Filter by block or status.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z.string().optional().describe('Optional Project ID (project mode: no user context)'),
      blockId: z.string().optional().describe('Only todos linked to this block'),
      status: z.enum(['open', 'done', 'all']).optional().describe('Default: all'),
    },
    async ({ sessionId, projectId, blockId, status }) => {
      const ctx = await resolveTargetContext({ sessionId, projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });
      const [blocks, all] = await Promise.all([store.listBlocks(ctx.project.id), store.listTodos(ctx.project.id)]);
      const todos = all.filter(
        (t) => (!blockId || t.blockId === blockId) && (status === 'open' ? !t.done : status === 'done' ? t.done : true)
      );
      return jsonText({
        ...contextMeta(ctx),
        total: all.length,
        open: all.filter((t) => !t.done).length,
        todos: todos.map((t) => formatTodoForAgent(t, blocks)),
      });
    }
  );

  server.tool(
    'create_todo',
    'Add a todo, optionally linked to one block. It is appended to the end of the list unless you place it with afterTodoId / beforeTodoId / position.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z.string().optional().describe('Optional Project ID (project mode: no user context)'),
      title: TODO_TITLE_SCHEMA,
      blockId: TODO_BLOCK_SCHEMA,
      afterTodoId: z.string().optional().describe('Place right after this todo'),
      beforeTodoId: z.string().optional().describe('Place right before this todo'),
      position: z.enum(['start', 'end']).optional().describe('Place at the start or end of the list (default end)'),
    },
    async ({ sessionId, projectId, title, blockId, afterTodoId, beforeTodoId, position }) => {
      const ctx = await resolveTargetContext({ sessionId, projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });
      const blocks = await store.listBlocks(ctx.project.id);
      try {
        const [todo] = await store.createTodos(
          ctx.project.id,
          [{ title, blockId, afterId: afterTodoId, beforeId: beforeTodoId, to: position }],
          'agent'
        );
        broadcastProjectUpdate(ctx.project.id, 'mcp:create_todo');
        return jsonText({ ...contextMeta(ctx), todo: formatTodoForAgent(todo, blocks) });
      } catch (err) {
        return todoFailure(err, blocks);
      }
    }
  );

  server.tool(
    'update_todo',
    'Change a todo\'s title and/or the block it is linked to (blockId: null makes it project-wide). To check it off use set_todo_done; to reorder use move_todo.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z.string().optional().describe('Optional Project ID (project mode: no user context)'),
      todoId: z.string().describe('Todo id'),
      version: TODO_VERSION_SCHEMA,
      title: TODO_TITLE_SCHEMA.optional(),
      blockId: z.string().nullable().optional().describe('New block id, or null for project-wide. Omit to keep.'),
    },
    async ({ sessionId, projectId, todoId, version, title, blockId }) => {
      const ctx = await resolveTargetContext({ sessionId, projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });
      const found = await todoInContext(ctx, todoId);
      if (found.fail) return found.fail;
      const blocks = await store.listBlocks(ctx.project.id);
      try {
        const todo = await store.updateTodo(todoId, version, { title, blockId }, 'agent');
        if (!todo) return jsonText({ error: `Todo "${todoId}" not found.` });
        broadcastProjectUpdate(ctx.project.id, 'mcp:update_todo');
        return jsonText({ ...contextMeta(ctx), todo: formatTodoForAgent(todo, blocks) });
      } catch (err) {
        return todoFailure(err, blocks);
      }
    }
  );

  server.tool(
    'set_todo_done',
    'Check a todo off (done: true) or revert it to open (done: false).',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z.string().optional().describe('Optional Project ID (project mode: no user context)'),
      todoId: z.string().describe('Todo id'),
      version: TODO_VERSION_SCHEMA,
      done: z.boolean(),
    },
    async ({ sessionId, projectId, todoId, version, done }) => {
      const ctx = await resolveTargetContext({ sessionId, projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });
      const found = await todoInContext(ctx, todoId);
      if (found.fail) return found.fail;
      const blocks = await store.listBlocks(ctx.project.id);
      try {
        const todo = await store.updateTodo(todoId, version, { done }, 'agent');
        if (!todo) return jsonText({ error: `Todo "${todoId}" not found.` });
        broadcastProjectUpdate(ctx.project.id, 'mcp:set_todo_done');
        return jsonText({ ...contextMeta(ctx), todo: formatTodoForAgent(todo, blocks) });
      } catch (err) {
        return todoFailure(err, blocks);
      }
    }
  );

  server.tool(
    'move_todo',
    'Reorder a todo: place it after / before another todo, or at the start / end of the list. The order is one project-wide sequence.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z.string().optional().describe('Optional Project ID (project mode: no user context)'),
      todoId: z.string().describe('Todo id to move'),
      version: TODO_VERSION_SCHEMA,
      afterTodoId: z.string().optional().describe('Place right after this todo'),
      beforeTodoId: z.string().optional().describe('Place right before this todo'),
      position: z.enum(['start', 'end']).optional(),
    },
    async ({ sessionId, projectId, todoId, version, afterTodoId, beforeTodoId, position }) => {
      const ctx = await resolveTargetContext({ sessionId, projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });
      const found = await todoInContext(ctx, todoId);
      if (found.fail) return found.fail;
      if (!afterTodoId && !beforeTodoId && !position) {
        return jsonText({ error: 'Give afterTodoId, beforeTodoId or position.' });
      }
      const blocks = await store.listBlocks(ctx.project.id);
      try {
        const todo = await store.updateTodo(
          todoId,
          version,
          { move: { afterId: afterTodoId, beforeId: beforeTodoId, to: position } },
          'agent'
        );
        if (!todo) return jsonText({ error: `Todo "${todoId}" not found.` });
        broadcastProjectUpdate(ctx.project.id, 'mcp:move_todo');
        return jsonText({ ...contextMeta(ctx), todo: formatTodoForAgent(todo, blocks) });
      } catch (err) {
        return todoFailure(err, blocks);
      }
    }
  );

  server.tool(
    'delete_todo',
    'Delete a todo.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z.string().optional().describe('Optional Project ID (project mode: no user context)'),
      todoId: z.string().describe('Todo id'),
      version: TODO_VERSION_SCHEMA,
    },
    async ({ sessionId, projectId, todoId, version }) => {
      const ctx = await resolveTargetContext({ sessionId, projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });
      const found = await todoInContext(ctx, todoId);
      if (found.fail) return found.fail;
      const blocks = await store.listBlocks(ctx.project.id);
      try {
        const gone = await store.deleteTodo(todoId, version);
        if (gone) broadcastProjectUpdate(ctx.project.id, 'mcp:delete_todo');
        return jsonText({ ...contextMeta(ctx), deleted: Boolean(gone), todoId });
      } catch (err) {
        return todoFailure(err, blocks);
      }
    }
  );

  // --- Per-Day Hotel Tools ---

  server.tool(
    'set_day_hotel',
    'Set or update an optional morning Start or evening End hotel location (with optional flexible departure/arrival time) for a specific date.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z
        .string()
        .optional()
        .describe('Optional Project ID (project mode: no user context)'),
      baseVersion: BASE_VERSION_SCHEMA,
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
      const ctx = await resolveTargetContext({ sessionId: args.sessionId, projectId: args.projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });

      const { project } = ctx;
      const base = await requireBase(ctx, args.baseVersion);
      if ('fail' in base) return base.fail;
      try {
        const hotelRes = await store.upsertDayHotel(base.pre, project.id, {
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
        }, { actor: 'agent', action: 'mcp:set_day_hotel' });
        broadcastProjectUpdate(ctx.project.id, 'mcp:set_day_hotel');
        return jsonText({
          ...contextMeta(ctx),
          projectVersion: mintVersionToken(project.id, hotelRes.newVersion),
          hotel: hotelRes.hotel,
        });
      } catch (err) {
        return failure(err, project.id);
      }
    }
  );

  server.tool(
    'remove_day_hotel',
    'Remove a Start or End hotel entry by hotelId inside the accessible project.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z.string().optional().describe('Optional Project ID (project mode: no user context)'),
      baseVersion: BASE_VERSION_SCHEMA,
      hotelId: z.string().describe('Hotel ID to remove'),
    },
    async ({ sessionId, projectId, baseVersion, hotelId }) => {
      const ctx = await resolveTargetContext({ sessionId, projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });

      const h = await store.getHotel(hotelId);
      if (!h || h.projectId !== ctx.project.id) {
        return jsonText({
          deleted: false,
          error: `Hotel "${hotelId}" not found in project "${ctx.project.id}".`,
        });
      }
      const base = await requireBase(ctx, baseVersion);
      if ('fail' in base) return base.fail;
      try {
        const res = await store.deleteDayHotel(base.pre, hotelId, { actor: 'agent', action: 'mcp:remove_day_hotel' });
        if (res) broadcastProjectUpdate(ctx.project.id, 'mcp:remove_day_hotel');
        return jsonText({
          ...contextMeta(ctx),
          projectVersion: res
            ? mintVersionToken(ctx.project.id, res.newVersion)
            : await versionToken(ctx.project.id),
          deleted: Boolean(res),
          hotelId,
        });
      } catch (err) {
        return failure(err, ctx.project.id);
      }
    }
  );

  // --- Full Plan Construction ---

  server.tool(
    'build_full_plan',
    'Construct a full multi-day itinerary (dates, daily optional hotels, activity blocks, and transition blocks) for the target project atomically.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z
        .string()
        .optional()
        .describe('Optional Project ID (project mode: no user context)'),
      baseVersion: BASE_VERSION_SCHEMA,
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
            places: z.array(PLACE_SCHEMA).optional().describe(PLACES_DESC),
          })
        )
        .min(1),
    },
    async (args) => {
      const ctx = await resolveTargetContext({ sessionId: args.sessionId, projectId: args.projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });

      const existing = ctx.project;
      const base = await requireBase(ctx, args.baseVersion);
      if ('fail' in base) return base.fail;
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

        const result = await store.replacePlan(base.pre, existing.id, {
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
              places: b.places as BlockPlace[] | undefined,
            };
          }),
        });

        broadcastProjectUpdate(ctx.project.id, 'mcp:build_full_plan');
        return jsonText({
          ...contextMeta(ctx),
          projectVersion: mintVersionToken(existing.id, result.newVersion),
          project: result.project,
          hotelsCreated: result.hotels.length,
          blocksCreated: result.blocks.length,
        });
      } catch (err) {
        return failure(err, existing.id);
      }
    }
  );

  // --- Version History Tools ---

  server.tool(
    'list_project_versions',
    'List the edit history / versions of the accessible project, showing whether each edit was made by the human user or an MCP agent.',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z.string().optional().describe('Optional Project ID (project mode: no user context)'),
      actor: z.enum(['user', 'agent']).optional().describe('Optional filter by actor'),
      limit: z.number().int().min(1).max(100).optional().describe('Max versions to return (default 25)'),
    },
    async (args) => {
      const ctx = await resolveTargetContext({ sessionId: args.sessionId, projectId: args.projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });

      const versions = await store.listVersions(ctx.project.id, {
        actor: args.actor,
        limit: args.limit ?? 25,
      });
      return jsonText({
        ...contextMeta(ctx),
        projectVersion: await versionToken(ctx.project.id),
        versions,
      });
    }
  );

  server.tool(
    'restore_project_version',
    'Non-destructively restore the accessible project to a prior versionId (creates a new version preserving full history).',
    {
      sessionId: z.string().optional().describe('Optional Session ID shown in TripCanvas (implies the project; adds user context)'),
      projectId: z.string().optional().describe('Optional Project ID (project mode: no user context)'),
      baseVersion: BASE_VERSION_SCHEMA,
      versionId: z.string().describe('Version ID from list_project_versions'),
    },
    async (args) => {
      const ctx = await resolveTargetContext({ sessionId: args.sessionId, projectId: args.projectId });
      if ('error' in ctx) return jsonText({ error: ctx.error });
      const base = await requireBase(ctx, args.baseVersion);
      if ('fail' in base) return base.fail;

      try {
        const res = await store.restoreVersion(base.pre, ctx.project.id, args.versionId, {
          actor: 'agent',
          action: 'mcp:restore_version',
        });
        broadcastProjectUpdate(ctx.project.id, 'mcp:restore_version');
        return jsonText({
          ...contextMeta(ctx),
          projectVersion: mintVersionToken(ctx.project.id, res.newVersion),
          restoredVersion: res.restoredVersion,
          newVersion: res.newVersionSummary,
        });
      } catch (err) {
        return failure(err, ctx.project.id);
      }
    }
  );

  // --- Resources ---

  server.resource(
    'session-context',
    new ResourceTemplate('trip://sessions/{sessionId}/context', { list: undefined }),
    { description: 'Live project context for a specific TripCanvas session ID.' },
    async (uri, { sessionId }) => {
      const ctx = await resolveTargetContext({ sessionId: String(sessionId) });
      const body =
        'error' in ctx
          ? { error: ctx.error }
          : { mode: ctx.mode, session: ctx.session, project: ctx.project };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(body, null, 2),
          },
        ],
      };
    }
  );

  return server;
}
