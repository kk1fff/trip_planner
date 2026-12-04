import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  DATA_DIR,
  DB_PATH,
  branchProjectFromVersion,
  claimLegacySessionKey,
  closeDatabase,
  createBlock,
  createProject,
  createSession,
  deleteBlock,
  deleteDayHotel,
  deleteProject,
  ensureBaselineVersion,
  getBlock,
  getHotel,
  getProject,
  getProjectVersion,
  getSessionMapSnapshot,
  getSnapshot,
  isValidId,
  listProjectVersions,
  purgeExpiredSessions,
  recordProjectVersion,
  replaceProjectPlan,
  restoreProjectVersion,
  saveProjectCheckpoint,
  renewSession,
  updateBlock,
  updateProject,
  updateSessionState,
  upsertDayHotel,
  upsertSessionMapSnapshot,
} from './db.js';
import { sessionFromCookie, setSessionCookie } from './auth.js';
import { broadcastProjectDeleted, broadcastProjectUpdate, broadcastSessionUpdate, getSseStats, registerSseClient } from './events.js';
import { fetchOsrmMultiRoute, geocodeLocation } from './geo.js';
import { createTripPlannerMcpServer } from './mcp.js';
import type { Project, SessionState, TravelMode, VersionActor } from '../shared/types.js';

const PORT = Number(process.env.PORT || 3001);
const ALLOWED_TRAVEL_MODES = new Set<TravelMode>(['transit', 'walking', 'driving', 'bicycling']);
const app = express();

// Behind nginx / a TLS-terminating proxy: lets req.secure reflect X-Forwarded-Proto
app.set('trust proxy', true);
app.use(cors());
app.use(express.json({ limit: '5mb' }));

declare module 'express-serve-static-core' {
  interface Locals {
    project: Project;
    /** The browser session proven by this request's signed cookie (user presence), if any. */
    session: SessionState | null;
  }
}

// --- Health ---
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    mcpEndpoint: `http://localhost:${PORT}/mcp`,
    sse: getSseStats(),
    dataDir: DATA_DIR,
    dbPath: DB_PATH,
  });
});

// Expired sessions are purged on a timer; reads also re-check expiry.
purgeExpiredSessions();
setInterval(() => {
  try {
    purgeExpiredSessions();
  } catch (err) {
    console.error('Session purge failed:', err);
  }
}, 60 * 60 * 1000).unref();

// --- Legacy `?session=<key>` URL migration (one-shot) ---
// Maps an old session key to its project, mints a NEW session for it (cookie), and deletes the old key.
app.post('/api/legacy/sessions/:oldKey/claim', (req, res) => {
  const claimed = claimLegacySessionKey(req.params.oldKey);
  if (!claimed) return res.status(404).json({ error: 'Unknown or already-migrated session key.' });
  const tz = typeof req.body?.tz === 'string' ? req.body.tz : undefined;
  const session = createSession(claimed.activeProjectId, tz);
  setSessionCookie(req, res, claimed.activeProjectId, session.sessionId);
  res.json({
    projectId: claimed.activeProjectId,
    projectIds: claimed.projectIds,
    projects: claimed.projectIds
      .map((id) => getProject(id))
      .filter((p): p is Project => Boolean(p))
      .map((p) => ({ id: p.id, name: p.name })),
  });
});

// --- Projects: create (no project/session needed) ---
app.post('/api/projects', (req, res) => {
  try {
    const project = createProject(req.body ?? {});
    res.status(201).json(project);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// --- Everything under /api/projects/:projectId ---
// The project id is the capability (unguessable UUID). A valid signed cookie additionally
// identifies the user's session; browser activity renews it (MCP never does).
app.use('/api/projects/:projectId', (req, res, next) => {
  const projectId = req.params.projectId;
  if (!isValidId(projectId)) return res.status(400).json({ error: 'Invalid project id.' });
  const project = getProject(projectId);
  if (!project) return res.status(404).json({ error: 'Project not found' });
  res.locals.project = project;
  const session = sessionFromCookie(req, projectId);
  // Browser activity renews the session AND slides the cookie, so a long-lived tab never
  // outlives its cookie. (MCP never reaches this path.)
  if (session && renewSession(session.sessionId) === 'renewed') {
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
app.post('/api/projects/:projectId/session', (req, res) => {
  const project: Project = res.locals.project;
  let session: SessionState | null = res.locals.session;
  if (!session) {
    const tz = typeof req.body?.tz === 'string' ? req.body.tz : undefined;
    session = createSession(project.id, tz);
    setSessionCookie(req, res, project.id, session.sessionId);
  }
  res.json({ session, created: session !== res.locals.session });
});

// --- SSE Live Sync (per browser session, broadcast per project) ---
app.get('/api/projects/:projectId/events', (req, res) => {
  const session = requireSession(res);
  if (!session) return;
  registerSseClient(session.projectId, session.sessionId, res);
});

app.get('/api/projects/:projectId/snapshot', (req, res) => {
  const session = requireSession(res);
  if (!session) return;
  res.json(getSnapshot(session.sessionId));
});

app.patch('/api/projects/:projectId/session/state', (req, res) => {
  const session = requireSession(res);
  if (!session) return;
  try {
    const updated = updateSessionState(session.sessionId, req.body ?? {});
    broadcastSessionUpdate(session.projectId, session.sessionId, 'ui:state');
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// --- Map viewport snapshot & freehand drawings (for MCP collaboration, per session) ---
app.post('/api/projects/:projectId/session/map-snapshot', (req, res) => {
  const session = requireSession(res);
  if (!session) return;
  try {
    const saved = upsertSessionMapSnapshot(session.sessionId, req.body ?? {});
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
    res.status(400).json({ error: (err as Error).message });
  }
});

app.get('/api/projects/:projectId/session/map-snapshot', (req, res) => {
  const session = requireSession(res);
  if (!session) return;
  const snap = getSessionMapSnapshot(session.sessionId);
  if (!snap) {
    return res.json({ snapshot: null });
  }
  if (req.query.includeImage === '0') {
    const { imageBase64: _omit, ...meta } = snap;
    return res.json({ snapshot: meta });
  }
  res.json({ snapshot: snap });
});

// --- Project data (capability = project id) ---
app.patch('/api/projects/:projectId', (req, res) => {
  const existing: Project = res.locals.project;
  try {
    ensureBaselineVersion(existing.id);
    const updated = updateProject(existing.id, req.body ?? {});
    recordProjectVersion(existing.id, {
      actor: 'user',
      action: 'update_project',
    });
    broadcastProjectUpdate(existing.id, 'ui:update_project');
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.delete('/api/projects/:projectId', (req, res) => {
  const existing: Project = res.locals.project;
  const ok = deleteProject(existing.id);
  if (!ok) return res.status(404).json({ error: 'Project not found' });
  broadcastProjectDeleted(existing.id);
  res.json({ deleted: true });
});

app.post('/api/projects/:projectId/plan', (req, res) => {
  const existing: Project = res.locals.project;
  try {
    const result = replaceProjectPlan(existing.id, {
      ...req.body,
      actor: 'user',
    });
    broadcastProjectUpdate(existing.id, 'ui:replace_plan');
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// --- Blocks (Activity & Transition) ---
app.post('/api/projects/:projectId/blocks', (req, res) => {
  const proj: Project = res.locals.project;
  try {
    ensureBaselineVersion(proj.id);
    const block = createBlock({
      ...req.body,
      projectId: proj.id,
      updatedBy: 'user',
    });
    recordProjectVersion(proj.id, {
      actor: 'user',
      action: block.kind === 'transition' ? 'create_transition' : 'create_block',
    });
    broadcastProjectUpdate(proj.id, 'ui:create_block');
    res.status(201).json(block);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.patch('/api/projects/:projectId/blocks/:blockId', (req, res) => {
  const proj: Project = res.locals.project;
  const existing = getBlock(req.params.blockId);
  if (!existing || existing.projectId !== proj.id) {
    return res.status(404).json({ error: 'Block not found' });
  }
  try {
    ensureBaselineVersion(proj.id);
    const updated = updateBlock(existing.id, {
      ...req.body,
      updatedBy: req.body?.updatedBy ?? 'user',
    });
    const allowedBlockActions = new Set(['update_block', 'move_block', 'resize_block']);
    const action =
      typeof req.body?.action === 'string' && allowedBlockActions.has(req.body.action)
        ? req.body.action
        : 'update_block';
    recordProjectVersion(proj.id, {
      actor: req.body?.updatedBy === 'agent' ? 'agent' : 'user',
      action,
    });
    broadcastProjectUpdate(proj.id, 'ui:update_block');
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.delete('/api/projects/:projectId/blocks/:blockId', (req, res) => {
  const proj: Project = res.locals.project;
  const existing = getBlock(req.params.blockId);
  if (!existing || existing.projectId !== proj.id) {
    return res.status(404).json({ error: 'Block not found' });
  }
  ensureBaselineVersion(proj.id);
  const result = deleteBlock(existing.id);
  if (result.deleted) {
    recordProjectVersion(proj.id, {
      actor: 'user',
      action: 'delete_block',
    });
  }
  broadcastProjectUpdate(proj.id, 'ui:delete_block');
  res.json({ deleted: true });
});

// --- Per-Day Start / End Hotels ---
app.put('/api/projects/:projectId/hotels', (req, res) => {
  const proj: Project = res.locals.project;
  try {
    ensureBaselineVersion(proj.id);
    const hotel = upsertDayHotel({
      ...req.body,
      projectId: proj.id,
    });
    recordProjectVersion(proj.id, {
      actor: 'user',
      action: 'set_day_hotel',
    });
    broadcastProjectUpdate(proj.id, 'ui:upsert_hotel');
    res.json(hotel);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.delete('/api/projects/:projectId/hotels/:hotelId', (req, res) => {
  const proj: Project = res.locals.project;
  const existing = getHotel(req.params.hotelId);
  if (!existing || existing.projectId !== proj.id) {
    return res.status(404).json({ error: 'Hotel not found' });
  }
  ensureBaselineVersion(proj.id);
  const resDel = deleteDayHotel(existing.id);
  if (resDel.deleted) {
    recordProjectVersion(proj.id, {
      actor: 'user',
      action: 'delete_day_hotel',
    });
  }
  broadcastProjectUpdate(proj.id, 'ui:delete_hotel');
  res.json({ deleted: resDel.deleted });
});

// --- Project Version History, Checkpoints, Restore & Branching ---
app.get('/api/projects/:projectId/versions', (req, res) => {
  const proj: Project = res.locals.project;
  const actorRaw = typeof req.query.actor === 'string' ? req.query.actor : undefined;
  const actor: VersionActor | undefined =
    actorRaw === 'user' || actorRaw === 'agent' ? actorRaw : undefined;
  const blockId = typeof req.query.blockId === 'string' && req.query.blockId.trim()
    ? req.query.blockId.trim()
    : undefined;
  const checkpointsOnly = req.query.checkpointsOnly === 'true';

  res.json(listProjectVersions(proj.id, { actor, blockId, checkpointsOnly }));
});

app.get('/api/projects/:projectId/versions/:versionId', (req, res) => {
  const proj: Project = res.locals.project;
  const detail = getProjectVersion(proj.id, req.params.versionId);
  if (!detail) return res.status(404).json({ error: 'Version not found' });
  res.json(detail);
});

app.post('/api/projects/:projectId/checkpoints', (req, res) => {
  const proj: Project = res.locals.project;
  try {
    const checkpointName =
      typeof req.body?.checkpointName === 'string' ? req.body.checkpointName : null;
    const versionId =
      typeof req.body?.versionId === 'string' && req.body.versionId.trim()
        ? req.body.versionId.trim()
        : undefined;
    const updated = saveProjectCheckpoint(proj.id, {
      checkpointName,
      versionId,
      actor: 'user',
    });
    broadcastProjectUpdate(proj.id, 'ui:checkpoint');
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.post('/api/projects/:projectId/versions/:versionId/restore', (req, res) => {
  const proj: Project = res.locals.project;
  try {
    const rawAction = req.body?.action;
    const actionOverride =
      rawAction === 'undo' || rawAction === 'redo' ? rawAction : 'restore_version';
    const result = restoreProjectVersion(
      proj.id,
      req.params.versionId,
      'user',
      actionOverride
    );
    broadcastProjectUpdate(
      proj.id,
      actionOverride === 'undo'
        ? 'ui:undo'
        : actionOverride === 'redo'
          ? 'ui:redo'
          : 'ui:restore_version'
    );
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.post('/api/projects/:projectId/versions/:versionId/branch', (req, res) => {
  const proj: Project = res.locals.project;
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name : undefined;
    const created = branchProjectFromVersion(proj.id, req.params.versionId, name);
    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// --- Zero-Key Geocoding & OSRM Multi-Stop Route Preview ---
app.get('/api/geocode', async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (!q) return res.json([]);
  try {
    const results = await geocodeLocation(q);
    res.json(results);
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
  if (!result) {
    return res.status(404).json({ error: 'No route geometry available' });
  }
  res.json(result);
});

const STRICT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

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

  const mcpServer = createTripPlannerMcpServer({
    sessionId: rawQuerySession || undefined,
    projectId: rawQueryProject || undefined,
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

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

const httpServer = app.listen(PORT, '0.0.0.0', () => {
  console.log(`TripCanvas Server listening on http://localhost:${PORT}`);
  console.log(`MCP Streamable HTTP endpoint: http://localhost:${PORT}/mcp`);
  console.log(`SQLite database: ${DB_PATH}`);
});

function shutdown(signal: string) {
  console.log(`Received ${signal}, shutting down TripCanvas...`);
  httpServer.close(() => {
    closeDatabase();
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
