import { MAX_PRESENCE_BODY_BYTES, normalizePresence } from './domain/presence.js';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mintVersionToken, sessionFromCookie, setSessionCookie, verifyVersionToken } from './auth.js';
import { isValidId } from './domain/common.js';
import type { TodoPlacement } from './domain/todos.js';
import type { EventHub } from './events.js';
import { fetchOsrmMultiRoute, geocodeLocation } from './geo.js';
import { createTripPlannerMcpServer } from './mcp.js';
import { getSnapshot } from './snapshot.js';
import {
  ConflictError,
  NotFoundError,
  StoreUnavailableError,
  TodoConflictError,
  type ImportReport,
  type Precondition,
  type Store,
  type StartupStage,
} from './store/index.js';
import type { Project, SessionState, TravelMode, VersionActor } from '../shared/types.js';

const ALLOWED_TRAVEL_MODES = new Set<TravelMode>(['transit', 'walking', 'driving', 'bicycling']);
const STRICT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** What the HTTP layer needs from the process: the store (once ready) and live-sync hub. */
export interface AppRuntime {
  port: number;
  stage: StartupStage | 'error';
  error?: string;
  store: Store | null;
  hub: EventHub;
  startup?: { schemaVersion: number; serverVersion: string; import: ImportReport };
}

declare module 'express-serve-static-core' {
  interface Locals {
    project: Project;
    /** The browser session proven by this request's signed cookie (user presence), if any. */
    session: SessionState | null;
  }
}

export function createApp(rt: AppRuntime): express.Express {
  const app = express();
  const store = (): Store => rt.store as Store;

  // Behind nginx / a TLS-terminating proxy: lets req.secure reflect X-Forwarded-Proto
  app.set('trust proxy', true);
  app.use(cors({ exposedHeaders: ['X-Project-Version'] }));
  app.use(express.json({ limit: '5mb' }));

  // --- Health: 503 until the database is connected, migrated and (if due) imported ---
  app.get('/api/health', async (_req, res) => {
    if (rt.stage !== 'ready' || !rt.store) {
      return res.status(503).json({ ok: false, status: rt.stage, ...(rt.error ? { error: rt.error } : {}) });
    }
    try {
      const h = await rt.store.health();
      res.json({
        ok: true,
        status: 'ready',
        mcpEndpoint: `http://localhost:${rt.port}/mcp`,
        sse: rt.hub.getSseStats(),
        db: { reachable: h.reachable, schemaVersion: h.schemaVersion, serverVersion: h.serverVersion },
        import: { status: rt.startup?.import.status ?? 'unknown' },
      });
    } catch (err) {
      res.status(503).json({ ok: false, status: 'database_unreachable', error: (err as Error).message });
    }
  });

  // Everything else needs the store.
  app.use(['/api', '/mcp'], (_req, res, next) => {
    if (rt.stage !== 'ready' || !rt.store) {
      return res.status(503).json({ error: 'Service is starting; try again shortly.', status: rt.stage });
    }
    next();
  });

  /** Token for the project's current version (sent back on conflicts and as `X-Project-Version`). */
  async function currentToken(projectId: string): Promise<string> {
    return mintVersionToken(projectId, (await store().getCurrentVersion(projectId)) ?? 0);
  }

  /**
   * Turns the request's `If-Match` header into a precondition. Writes without one are refused
   * (428); forged, foreign or stale tokens are refused (409) with the current token to retry with.
   */
  async function requirePrecondition(req: express.Request, res: express.Response): Promise<Precondition | null> {
    const project: Project = res.locals.project;
    const raw = req.header('if-match');
    if (!raw) {
      res.status(428).json({
        error: 'This change must state the project version it is based on (If-Match header).',
        code: 'version_required',
        versionToken: await currentToken(project.id),
      });
      return null;
    }
    const base = verifyVersionToken(project.id, raw);
    if (base === null) {
      res.status(409).json({
        error: 'Invalid or outdated version token; reload the project and try again.',
        code: 'conflict',
        versionToken: await currentToken(project.id),
      });
      return null;
    }
    return { baseVersion: base };
  }

  async function sendError(res: express.Response, err: unknown, projectId?: string): Promise<void> {
    if (err instanceof ConflictError) {
      res.status(409).json({
        error: err.message,
        code: 'conflict',
        versionToken: projectId ? mintVersionToken(projectId, err.currentVersion) : undefined,
      });
      return;
    }
    if (err instanceof NotFoundError) {
      res.status(404).json({ error: err.message });
      return;
    }
    // Database trouble (outage, constraint violation we did not anticipate) is the server's problem,
    // not bad input, and its message (host, SQL) is not for the client.
    const e = err as { code?: unknown; severity?: unknown };
    if (err instanceof StoreUnavailableError || (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) && e.severity)) {
      console.error('Database error:', err);
      res.status(503).json({ error: 'The database could not complete this request. Try again shortly.' });
      return;
    }
    res.status(400).json({ error: (err as Error).message });
  }

  function stampVersion(res: express.Response, projectId: string, version: number): void {
    res.setHeader('X-Project-Version', mintVersionToken(projectId, version));
  }

  // Expired sessions are purged on a timer; reads also re-check expiry.
  const purge = () => {
    if (rt.store) rt.store.purgeExpiredSessions().catch((err) => console.error('Session purge failed:', err));
  };
  setInterval(purge, 60 * 60 * 1000).unref();

  // --- Legacy `?session=<key>` URL migration (one-shot) ---
  app.post('/api/legacy/sessions/:oldKey/claim', async (req, res) => {
    const claimed = await store().claimLegacySessionKey(req.params.oldKey);
    if (!claimed) return res.status(404).json({ error: 'Unknown or already-migrated session key.' });
    const session = await store().createSession(claimed.activeProjectId);
    setSessionCookie(req, res, claimed.activeProjectId, session.sessionId);
    const projects = (await Promise.all(claimed.projectIds.map((id) => store().getProject(id)))).filter(
      (p): p is Project => Boolean(p)
    );
    res.json({
      projectId: claimed.activeProjectId,
      projectIds: claimed.projectIds,
      projects: projects.map((p) => ({ id: p.id, name: p.name })),
    });
  });

  // --- Projects: create (no project/session needed) ---
  app.post('/api/projects', async (req, res) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const project = await store().createProject({
        name: b.name as string | undefined,
        description: b.description as string | undefined,
        homeTimezone: b.homeTimezone as string | undefined,
        startDate: b.startDate as string | undefined,
        numDays: b.numDays as number | undefined,
        dates: b.dates as string[] | undefined,
        actor: 'user',
      });
      stampVersion(res, project.id, (await store().getCurrentVersion(project.id)) ?? 1);
      res.status(201).json(project);
    } catch (err) {
      await sendError(res, err);
    }
  });

  // --- Everything under /api/projects/:projectId ---
  // The project id is the capability (unguessable UUID). A valid signed cookie additionally
  // identifies the user's session; browser activity renews it (MCP never reaches this path).
  app.use('/api/projects/:projectId', async (req, res, next) => {
    const projectId = req.params.projectId;
    if (!isValidId(projectId)) return res.status(400).json({ error: 'Invalid project id.' });
    const project = await store().getProject(projectId);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    res.locals.project = project;
    // Every response about a project says which version it reflects; writes override it below.
    stampVersion(res, projectId, (await store().getCurrentVersion(projectId)) ?? 0);
    const session = await sessionFromCookie(req, projectId, (id) => store().getSession(id));
    if (session && (await store().renewSession(session.sessionId)) === 'renewed') {
      setSessionCookie(req, res, projectId, session.sessionId);
    }
    res.locals.session = session;
    next();
  });

  function requireSession(res: express.Response): SessionState | null {
    const session = res.locals.session;
    if (!session) {
      res.status(401).json({ error: 'No valid browser session for this project.', code: 'no_session' });
      return null;
    }
    return session;
  }

  app.get('/api/projects/:projectId', (_req, res) => {
    res.json(res.locals.project);
  });

  // Bootstrap: reuse the cookie's session when valid, otherwise mint a new one.
  app.post('/api/projects/:projectId/session', async (req, res) => {
    const project: Project = res.locals.project;
    let session: SessionState | null = res.locals.session;
    if (!session) {
      session = await store().createSession(project.id);
      setSessionCookie(req, res, project.id, session.sessionId);
    }
    res.json({ session, created: session !== res.locals.session });
  });

  // Reset: the old id stops working at once (agents holding it are disconnected), this browser gets a new one.
  app.post('/api/projects/:projectId/session/reset', async (req, res) => {
    const old = requireSession(res);
    if (!old) return;
    try {
      const project: Project = res.locals.project;
      const fresh = await store().createSession(project.id);
      await store().deleteSession(old.sessionId);
      setSessionCookie(req, res, project.id, fresh.sessionId);
      res.json({ session: fresh });
    } catch (err) {
      await sendError(res, err);
    }
  });

  // The user dismisses the agent's highlight.
  app.delete('/api/projects/:projectId/session/focus', async (req, res) => {
    const session = requireSession(res);
    if (!session) return;
    try {
      await store().setAgentFocus(session.sessionId, null);
      void rt.hub.broadcastSessionUpdate(session.projectId, session.sessionId, 'agent:focus'); // other tabs on this session
      res.json({ ok: true });
    } catch (err) {
      await sendError(res, err);
    }
  });

  // --- SSE Live Sync (per browser session, broadcast per project) ---
  app.get('/api/projects/:projectId/events', (req, res) => {
    const session = requireSession(res);
    if (!session) return;
    rt.hub.registerSseClient(session.projectId, session.sessionId, res);
  });

  app.get('/api/projects/:projectId/snapshot', async (req, res) => {
    const session = requireSession(res);
    if (!session) return;
    const snap = await getSnapshot(store(), session.sessionId);
    res.setHeader('X-Project-Version', snap.versionToken);
    res.json(snap);
  });

  app.patch('/api/projects/:projectId/session/state', async (req, res) => {
    const session = requireSession(res);
    if (!session) return;
    try {
      const updated = await store().updateSessionState(session.sessionId, req.body ?? {});
      void rt.hub.broadcastSessionUpdate(session.projectId, session.sessionId, 'ui:state');
      res.json(updated);
    } catch (err) {
      await sendError(res, err);
    }
  });

  // --- Presence: what the phone shows and where it is, for an agent connected to this session ---
  const lastPresenceWrite = new Map<string, number>();
  app.put('/api/projects/:projectId/session/presence', async (req, res) => {
    const session = requireSession(res);
    if (!session) return;
    try {
      if (JSON.stringify(req.body ?? {}).length > MAX_PRESENCE_BODY_BYTES) {
        return void res.status(413).json({ error: 'Presence report is too large.' });
      }
      const now = Date.now();
      // At most one write per second per session; the phone already debounces, this is a backstop.
      if (now - (lastPresenceWrite.get(session.sessionId) ?? 0) < 1000) {
        return void res.status(429).json({ error: 'Too many presence reports.' });
      }
      lastPresenceWrite.set(session.sessionId, now); // stamp before any await so concurrent requests cannot both pass (per process)
      if (lastPresenceWrite.size > 5000) lastPresenceWrite.clear();
      const [blocks, hotels] = await Promise.all([
        store().listBlocks(session.projectId),
        store().listHotels(session.projectId),
      ]);
      const valid = new Set([...blocks.map((b) => `blk:${b.id}`), ...hotels.map((h) => `hotel:${h.id}`)]);
      const presence = normalizePresence(req.body, valid, now);
      await store().setSessionPresence(session.sessionId, presence);
      res.json({ ok: true });
    } catch (err) {
      lastPresenceWrite.delete(session.sessionId); // a rejected report must not block the corrected one
      await sendError(res, err);
    }
  });

  // --- Map viewport snapshot & freehand drawings (for MCP collaboration, per session) ---
  app.post('/api/projects/:projectId/session/map-snapshot', async (req, res) => {
    const session = requireSession(res);
    if (!session) return;
    try {
      const saved = await store().upsertMapSnapshot(session.sessionId, req.body ?? {});
      res.json({
        ok: true,
        sessionId: saved.sessionId,
        projectId: saved.projectId,
        width: saved.width,
        height: saved.height,
        zoom: saved.zoom,
        drawingCount: saved.drawings.length,
        updatedAt: saved.updatedAt,
      });
    } catch (err) {
      await sendError(res, err);
    }
  });

  app.get('/api/projects/:projectId/session/map-snapshot', async (req, res) => {
    const session = requireSession(res);
    if (!session) return;
    const snap = await store().getMapSnapshot(session.sessionId);
    if (!snap) return res.json({ snapshot: null });
    if (req.query.includeImage === '0') {
      const { imageBase64: _omit, ...meta } = snap;
      return res.json({ snapshot: meta });
    }
    res.json({ snapshot: snap });
  });

  // --- Project data (capability = project id) ---
  app.patch('/api/projects/:projectId', async (req, res) => {
    const existing: Project = res.locals.project;
    const pre = await requirePrecondition(req, res);
    if (!pre) return;
    try {
      const r = await store().updateProject(pre, existing.id, req.body ?? {}, {
        actor: 'user',
        action: 'update_project',
      });
      stampVersion(res, existing.id, r.newVersion);
      void rt.hub.broadcastProjectUpdate(existing.id, 'ui:update_project');
      res.json(r.project);
    } catch (err) {
      await sendError(res, err, existing.id);
    }
  });

  app.delete('/api/projects/:projectId', async (req, res) => {
    const existing: Project = res.locals.project;
    const pre = await requirePrecondition(req, res);
    if (!pre) return;
    try {
      const ok = await store().deleteProject(pre, existing.id);
      if (!ok) return res.status(404).json({ error: 'Project not found' });
      rt.hub.broadcastProjectDeleted(existing.id);
      res.json({ deleted: true });
    } catch (err) {
      await sendError(res, err, existing.id);
    }
  });

  app.post('/api/projects/:projectId/plan', async (req, res) => {
    const existing: Project = res.locals.project;
    const pre = await requirePrecondition(req, res);
    if (!pre) return;
    try {
      const { newVersion, ...result } = await store().replacePlan(pre, existing.id, {
        ...req.body,
        actor: 'user',
      });
      stampVersion(res, existing.id, newVersion);
      void rt.hub.broadcastProjectUpdate(existing.id, 'ui:replace_plan');
      res.json(result);
    } catch (err) {
      await sendError(res, err, existing.id);
    }
  });

  // --- Blocks (Activity & Transition) ---
  app.post('/api/projects/:projectId/blocks', async (req, res) => {
    const proj: Project = res.locals.project;
    const pre = await requirePrecondition(req, res);
    if (!pre) return;
    try {
      const r = await store().createBlock(
        pre,
        proj.id,
        { ...req.body, updatedBy: 'user' },
        {
          actor: 'user',
          action: req.body?.kind === 'transition' ? 'create_transition' : 'create_block',
        }
      );
      stampVersion(res, proj.id, r.newVersion);
      void rt.hub.broadcastProjectUpdate(proj.id, 'ui:create_block');
      res.status(201).json(r.block);
    } catch (err) {
      await sendError(res, err, proj.id);
    }
  });

  app.patch('/api/projects/:projectId/blocks/:blockId', async (req, res) => {
    const proj: Project = res.locals.project;
    const existing = await store().getBlock(req.params.blockId);
    if (!existing || existing.projectId !== proj.id) {
      return res.status(404).json({ error: 'Block not found' });
    }
    const pre = await requirePrecondition(req, res);
    if (!pre) return;
    try {
      const allowedBlockActions = new Set(['update_block', 'move_block', 'resize_block']);
      const action =
        typeof req.body?.action === 'string' && allowedBlockActions.has(req.body.action)
          ? req.body.action
          : 'update_block';
      const r = await store().updateBlock(
        pre,
        existing.id,
        { ...req.body, updatedBy: req.body?.updatedBy ?? 'user' },
        { actor: req.body?.updatedBy === 'agent' ? 'agent' : 'user', action }
      );
      if (!r) return res.status(404).json({ error: 'Block not found' });
      stampVersion(res, proj.id, r.newVersion);
      void rt.hub.broadcastProjectUpdate(proj.id, 'ui:update_block');
      res.json(r.block);
    } catch (err) {
      await sendError(res, err, proj.id);
    }
  });

  app.delete('/api/projects/:projectId/blocks/:blockId', async (req, res) => {
    const proj: Project = res.locals.project;
    const existing = await store().getBlock(req.params.blockId);
    if (!existing || existing.projectId !== proj.id) {
      return res.status(404).json({ error: 'Block not found' });
    }
    const pre = await requirePrecondition(req, res);
    if (!pre) return;
    try {
      const r = await store().deleteBlock(pre, existing.id, { actor: 'user', action: 'delete_block' });
      if (r) stampVersion(res, proj.id, r.newVersion);
      void rt.hub.broadcastProjectUpdate(proj.id, 'ui:delete_block');
      res.json({ deleted: true });
    } catch (err) {
      await sendError(res, err, proj.id);
    }
  });

  // --- Todos (not project content: no project version, no history; each todo has its own version) ---
  // PATCH/DELETE must say which todo version they are based on: `If-Match: <version>` (an integer;
  // forging one only causes a conflict, so it does not need to be signed like the project token).

  function requireTodoVersion(req: express.Request, res: express.Response): number | null {
    const raw = req.header('if-match');
    if (!raw) {
      res.status(428).json({ error: 'This change must state the todo version it is based on (If-Match header).', code: 'version_required' });
      return null;
    }
    const m = /^"?(\d{1,15})"?$/.exec(raw.trim());
    if (!m) {
      res.status(400).json({ error: 'If-Match must be the todo version (an integer).' });
      return null;
    }
    return Number(m[1]);
  }

  async function todoInProject(req: express.Request, res: express.Response) {
    const proj: Project = res.locals.project;
    const existing = await store().getTodo(req.params.todoId as string);
    if (!existing || existing.projectId !== proj.id) {
      res.status(404).json({ error: 'Todo not found' });
      return null;
    }
    return existing;
  }

  function sendTodoError(res: express.Response, err: unknown, projectId: string): Promise<void> | void {
    if (err instanceof TodoConflictError) {
      res.status(409).json({ error: err.message, code: 'todo_conflict', todo: err.current });
      return;
    }
    return sendError(res, err, projectId);
  }

  app.get('/api/projects/:projectId/todos', async (_req, res) => {
    const proj: Project = res.locals.project;
    res.json({ todos: await store().listTodos(proj.id) });
  });

  app.post('/api/projects/:projectId/todos', async (req, res) => {
    const proj: Project = res.locals.project;
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const [todo] = await store().createTodos(
        proj.id,
        [{ title: b.title as string, blockId: b.blockId as string | null | undefined, afterId: b.afterId as string | undefined, beforeId: b.beforeId as string | undefined, to: b.to as 'start' | 'end' | undefined }],
        'user'
      );
      void rt.hub.broadcastProjectUpdate(proj.id, 'ui:create_todo');
      res.status(201).json(todo);
    } catch (err) {
      await sendTodoError(res, err, proj.id);
    }
  });

  app.patch('/api/projects/:projectId/todos/:todoId', async (req, res) => {
    const proj: Project = res.locals.project;
    const existing = await todoInProject(req, res);
    if (!existing) return;
    const base = requireTodoVersion(req, res);
    if (base === null) return;
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      if (b.done !== undefined && typeof b.done !== 'boolean') {
        res.status(400).json({ error: '"done" must be true or false.' });
        return;
      }
      if (b.move === null) {
        res.status(400).json({ error: '"move" must be an object.' });
        return;
      }
      const todo = await store().updateTodo(
        existing.id,
        base,
        { title: b.title as string | undefined, done: b.done as boolean | undefined, blockId: b.blockId as string | null | undefined, move: b.move as TodoPlacement | undefined },
        'user'
      );
      if (!todo) return res.status(404).json({ error: 'Todo not found' });
      void rt.hub.broadcastProjectUpdate(proj.id, 'ui:update_todo');
      res.json(todo);
    } catch (err) {
      await sendTodoError(res, err, proj.id);
    }
  });

  app.delete('/api/projects/:projectId/todos/:todoId', async (req, res) => {
    const proj: Project = res.locals.project;
    const existing = await todoInProject(req, res);
    if (!existing) return;
    const base = requireTodoVersion(req, res);
    if (base === null) return;
    try {
      const gone = await store().deleteTodo(existing.id, base);
      if (!gone) return res.status(404).json({ error: 'Todo not found' });
      void rt.hub.broadcastProjectUpdate(proj.id, 'ui:delete_todo');
      res.json({ deleted: true });
    } catch (err) {
      await sendTodoError(res, err, proj.id);
    }
  });

  // --- Per-Day Start / End Hotels ---
  app.put('/api/projects/:projectId/hotels', async (req, res) => {
    const proj: Project = res.locals.project;
    const pre = await requirePrecondition(req, res);
    if (!pre) return;
    try {
      const r = await store().upsertDayHotel(pre, proj.id, req.body ?? {}, {
        actor: 'user',
        action: 'set_day_hotel',
      });
      stampVersion(res, proj.id, r.newVersion);
      void rt.hub.broadcastProjectUpdate(proj.id, 'ui:upsert_hotel');
      res.json(r.hotel);
    } catch (err) {
      await sendError(res, err, proj.id);
    }
  });

  app.delete('/api/projects/:projectId/hotels/:hotelId', async (req, res) => {
    const proj: Project = res.locals.project;
    const existing = await store().getHotel(req.params.hotelId);
    if (!existing || existing.projectId !== proj.id) {
      return res.status(404).json({ error: 'Hotel not found' });
    }
    const pre = await requirePrecondition(req, res);
    if (!pre) return;
    try {
      const r = await store().deleteDayHotel(pre, existing.id, { actor: 'user', action: 'delete_day_hotel' });
      if (r) stampVersion(res, proj.id, r.newVersion);
      void rt.hub.broadcastProjectUpdate(proj.id, 'ui:delete_hotel');
      res.json({ deleted: Boolean(r) });
    } catch (err) {
      await sendError(res, err, proj.id);
    }
  });

  // --- Project Version History, Checkpoints, Restore & Branching ---
  app.get('/api/projects/:projectId/versions', async (req, res) => {
    const proj: Project = res.locals.project;
    const actorRaw = typeof req.query.actor === 'string' ? req.query.actor : undefined;
    const actor: VersionActor | undefined =
      actorRaw === 'user' || actorRaw === 'agent' ? actorRaw : undefined;
    const blockId =
      typeof req.query.blockId === 'string' && req.query.blockId.trim()
        ? req.query.blockId.trim()
        : undefined;
    const checkpointsOnly = req.query.checkpointsOnly === 'true';
    res.json(await store().listVersions(proj.id, { actor, blockId, checkpointsOnly }));
  });

  app.get('/api/projects/:projectId/versions/:versionId', async (req, res) => {
    const proj: Project = res.locals.project;
    const detail = await store().getVersion(proj.id, req.params.versionId);
    if (!detail) return res.status(404).json({ error: 'Version not found' });
    res.json(detail);
  });

  app.post('/api/projects/:projectId/checkpoints', async (req, res) => {
    const proj: Project = res.locals.project;
    try {
      const checkpointName =
        typeof req.body?.checkpointName === 'string' ? req.body.checkpointName : null;
      const versionId =
        typeof req.body?.versionId === 'string' && req.body.versionId.trim()
          ? req.body.versionId.trim()
          : undefined;
      const updated = await store().saveCheckpoint(proj.id, { checkpointName, versionId });
      void rt.hub.broadcastProjectUpdate(proj.id, 'ui:checkpoint');
      res.json(updated);
    } catch (err) {
      await sendError(res, err);
    }
  });

  app.post('/api/projects/:projectId/versions/:versionId/restore', async (req, res) => {
    const proj: Project = res.locals.project;
    const pre = await requirePrecondition(req, res);
    if (!pre) return;
    try {
      const rawAction = req.body?.action;
      const actionOverride =
        rawAction === 'undo' || rawAction === 'redo' ? rawAction : 'restore_version';
      const r = await store().restoreVersion(pre, proj.id, req.params.versionId, {
        actor: 'user',
        action: actionOverride,
        actionOverride,
      });
      stampVersion(res, proj.id, r.newVersion);
      void rt.hub.broadcastProjectUpdate(
        proj.id,
        actionOverride === 'undo' ? 'ui:undo' : actionOverride === 'redo' ? 'ui:redo' : 'ui:restore_version'
      );
      res.json({ restoredVersion: r.restoredVersion, newVersion: r.newVersionSummary });
    } catch (err) {
      await sendError(res, err, proj.id);
    }
  });

  app.post('/api/projects/:projectId/versions/:versionId/branch', async (req, res) => {
    const proj: Project = res.locals.project;
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name : undefined;
      const created = await store().branchProject(proj.id, req.params.versionId, name);
      res.status(201).json(created);
    } catch (err) {
      await sendError(res, err);
    }
  });

  // --- Zero-Key Geocoding & OSRM Multi-Stop Route Preview ---
  app.get('/api/geocode', async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    if (!q) return res.json([]);
    try {
      res.json(await geocodeLocation(q));
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  app.post('/api/osrm-route', async (req, res) => {
    const points = Array.isArray(req.body?.points) ? req.body.points : [];
    const rawMode = String(req.body?.mode ?? 'driving') as TravelMode;
    const mode: TravelMode = ALLOWED_TRAVEL_MODES.has(rawMode) ? rawMode : 'driving';

    if (points.length > 50) {
      return res.status(400).json({ error: 'At most 50 coordinate points are supported per route.' });
    }
    const valid = points.filter(
      (p: unknown): p is { lat: number; lng: number } =>
        typeof p === 'object' &&
        p !== null &&
        typeof (p as { lat?: unknown }).lat === 'number' &&
        typeof (p as { lng?: unknown }).lng === 'number' &&
        Number.isFinite((p as { lat: number }).lat) &&
        Number.isFinite((p as { lng: number }).lng) &&
        (p as { lat: number }).lat >= -90 &&
        (p as { lat: number }).lat <= 90 &&
        (p as { lng: number }).lng >= -180 &&
        (p as { lng: number }).lng <= 180
    );
    if (valid.length < 2) {
      return res.status(400).json({ error: 'At least 2 valid coordinate points are required.' });
    }
    const result = await fetchOsrmMultiRoute({ points: valid, mode });
    if (!result) return res.status(404).json({ error: 'No route geometry available' });
    res.json(result);
  });

  // --- MCP Streamable HTTP Endpoint (/mcp?project=<id> or /mcp?session=<id>) ---
  app.post('/mcp', async (req, res) => {
    const rawQuerySession =
      typeof req.query.session === 'string'
        ? req.query.session.trim()
        : typeof req.headers['x-session-id'] === 'string'
          ? req.headers['x-session-id'].trim()
          : undefined;
    const rawQueryProject =
      typeof req.query.project === 'string'
        ? req.query.project.trim()
        : typeof req.headers['x-project-id'] === 'string'
          ? req.headers['x-project-id'].trim()
          : undefined;

    if (rawQuerySession !== undefined && rawQuerySession !== '' && !STRICT_ID_RE.test(rawQuerySession)) {
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32602, message: 'Invalid session parameter format.' },
        id: null,
      });
      return;
    }
    if (rawQueryProject !== undefined && rawQueryProject !== '' && !STRICT_ID_RE.test(rawQueryProject)) {
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32602, message: 'Invalid project parameter format.' },
        id: null,
      });
      return;
    }

    const mcpServer = createTripPlannerMcpServer(
      { sessionId: rawQuerySession || undefined, projectId: rawQueryProject || undefined },
      { store: store(), hub: rt.hub }
    );
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

    res.on('close', () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('MCP POST error:', err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal MCP server error' },
          id: null,
        });
      }
    }
  });

  app.get('/mcp', (_req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed. Use POST /mcp for Streamable HTTP.' },
      id: null,
    });
  });

  app.delete('/mcp', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  // --- Serve Built Frontend in Production / Docker ---
  const clientDistDir = path.join(process.cwd(), 'dist', 'client');
  if (fs.existsSync(clientDistDir)) {
    app.use(express.static(clientDistDir));
    app.get('/{*splat}', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/mcp')) return next();
      res.sendFile(path.join(clientDistDir, 'index.html'));
    });
  }

  // Last resort: an unexpected failure is a 500 with a message, never a hung request.
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('Unhandled error:', err);
    if (!res.headersSent) res.status(500).json({ error: (err as Error)?.message ?? 'Internal error' });
  });

  return app;
}
