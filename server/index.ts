import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  DATA_DIR,
  DB_PATH,
  branchProjectFromVersion,
  closeDatabase,
  createBlock,
  createProject,
  deleteBlock,
  deleteDayHotel,
  deleteProject,
  ensureBaselineVersion,
  ensureSession,
  getBlock,
  getHotel,
  getProject,
  getProjectVersion,
  getSessionMapSnapshot,
  getSnapshot,
  listProjectVersions,
  listProjects,
  recordProjectVersion,
  replaceProjectPlan,
  restoreProjectVersion,
  sanitizeSessionId,
  saveProjectCheckpoint,
  updateBlock,
  updateProject,
  updateSessionState,
  upsertDayHotel,
  upsertSessionMapSnapshot,
} from './db.js';
import { broadcastSessionUpdate, getSseStats, registerSseClient } from './events.js';
import { fetchOsrmMultiRoute, geocodeLocation } from './geo.js';
import { createTripPlannerMcpServer } from './mcp.js';
import type { TravelMode, VersionActor } from '../shared/types.js';

const PORT = Number(process.env.PORT || 3001);
const ALLOWED_TRAVEL_MODES = new Set<TravelMode>(['transit', 'walking', 'driving', 'bicycling']);
const app = express();

app.use(cors());
app.use(express.json({ limit: '5mb' }));

function requireSessionId(req: express.Request, res: express.Response): string | null {
  const raw =
    (typeof req.params.sessionId === 'string' && req.params.sessionId) ||
    (typeof req.headers['x-session-id'] === 'string' && req.headers['x-session-id']) ||
    (typeof req.query.session === 'string' && req.query.session);
  if (!raw || !raw.trim()) {
    res.status(401).json({ error: 'Missing session identifier (X-Session-Id header or session parameter).' });
    return null;
  }
  return sanitizeSessionId(raw);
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

// --- SSE Live Sync per Session ---
app.get('/api/events', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const preferredTz = typeof req.query.tz === 'string' ? req.query.tz : undefined;
  registerSseClient(sessionId, res, preferredTz);
});

// --- Session Snapshot & State ---
app.get('/api/sessions/:sessionId/snapshot', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const preferredTz = typeof req.query.tz === 'string' ? req.query.tz : undefined;
  res.json(getSnapshot(sessionId, preferredTz));
});

app.patch('/api/sessions/:sessionId/state', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  try {
    const updated = updateSessionState(sessionId, req.body ?? {});
    broadcastSessionUpdate(sessionId, 'ui:state');
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// --- Session Map Viewport Snapshot & Freehand Drawings (for MCP collaboration) ---
app.post('/api/sessions/:sessionId/map-snapshot', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  try {
    const saved = upsertSessionMapSnapshot(sessionId, req.body ?? {});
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

app.get('/api/sessions/:sessionId/map-snapshot', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const projectId =
    typeof req.query.projectId === 'string' && req.query.projectId.trim()
      ? req.query.projectId.trim()
      : undefined;
  const snap = getSessionMapSnapshot(sessionId, projectId);
  if (!snap) {
    return res.json({ snapshot: null });
  }
  if (req.query.includeImage === '0') {
    const { imageBase64: _omit, ...meta } = snap;
    return res.json({ snapshot: meta });
  }
  res.json({ snapshot: snap });
});

// --- Projects (strictly session-scoped) ---
app.get('/api/sessions/:sessionId/projects', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  ensureSession(sessionId);
  res.json(listProjects(sessionId));
});

app.post('/api/sessions/:sessionId/projects', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  try {
    ensureSession(sessionId);
    const project = createProject(sessionId, req.body ?? {});
    broadcastSessionUpdate(sessionId, 'ui:create_project');
    res.status(201).json(project);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.patch('/api/projects/:id', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const existing = getProject(req.params.id);
  if (!existing || existing.sessionId !== sessionId) {
    return res.status(404).json({ error: 'Project not found' });
  }
  try {
    ensureBaselineVersion(existing.id);
    const updated = updateProject(req.params.id, req.body ?? {});
    recordProjectVersion(existing.id, {
      actor: 'user',
      action: 'update_project',
    });
    broadcastSessionUpdate(existing.sessionId, 'ui:update_project');
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.delete('/api/sessions/:sessionId/projects/:id', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const ok = deleteProject(sessionId, req.params.id);
  if (!ok) return res.status(404).json({ error: 'Project not found' });
  broadcastSessionUpdate(sessionId, 'ui:delete_project');
  res.json({ deleted: true });
});

app.post('/api/projects/:id/plan', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const existing = getProject(req.params.id);
  if (!existing || existing.sessionId !== sessionId) {
    return res.status(404).json({ error: 'Project not found' });
  }
  try {
    const result = replaceProjectPlan(req.params.id, {
      ...req.body,
      actor: 'user',
    });
    broadcastSessionUpdate(existing.sessionId, 'ui:replace_plan');
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// --- Blocks (Activity & Transition, strictly session-scoped) ---
app.post('/api/projects/:id/blocks', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const proj = getProject(req.params.id);
  if (!proj || proj.sessionId !== sessionId) {
    return res.status(404).json({ error: 'Project not found' });
  }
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
    broadcastSessionUpdate(proj.sessionId, 'ui:create_block');
    res.status(201).json(block);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.patch('/api/blocks/:id', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const existing = getBlock(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Block not found' });
  const proj = getProject(existing.projectId);
  if (!proj || proj.sessionId !== sessionId) {
    return res.status(404).json({ error: 'Block not found' });
  }
  try {
    ensureBaselineVersion(proj.id);
    const updated = updateBlock(req.params.id, {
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
    broadcastSessionUpdate(proj.sessionId, 'ui:update_block');
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.delete('/api/blocks/:id', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const existing = getBlock(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Block not found' });
  const proj = getProject(existing.projectId);
  if (!proj || proj.sessionId !== sessionId) {
    return res.status(404).json({ error: 'Block not found' });
  }
  ensureBaselineVersion(proj.id);
  const result = deleteBlock(req.params.id);
  if (result.deleted) {
    recordProjectVersion(proj.id, {
      actor: 'user',
      action: 'delete_block',
    });
  }
  if (result.sessionId) broadcastSessionUpdate(result.sessionId, 'ui:delete_block');
  res.json({ deleted: true });
});

// --- Per-Day Start / End Hotels (strictly session-scoped) ---
app.put('/api/projects/:id/hotels', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const proj = getProject(req.params.id);
  if (!proj || proj.sessionId !== sessionId) {
    return res.status(404).json({ error: 'Project not found' });
  }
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
    broadcastSessionUpdate(proj.sessionId, 'ui:upsert_hotel');
    res.json(hotel);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.delete('/api/hotels/:id', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const existing = getHotel(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Hotel not found' });
  const proj = getProject(existing.projectId);
  if (!proj || proj.sessionId !== sessionId) {
    return res.status(404).json({ error: 'Hotel not found' });
  }
  ensureBaselineVersion(proj.id);
  const resDel = deleteDayHotel(req.params.id);
  if (resDel.deleted) {
    recordProjectVersion(proj.id, {
      actor: 'user',
      action: 'delete_day_hotel',
    });
  }
  if (resDel.sessionId) broadcastSessionUpdate(resDel.sessionId, 'ui:delete_hotel');
  res.json({ deleted: resDel.deleted });
});

// --- Project Version History, Checkpoints, Restore & Branching ---
app.get('/api/projects/:id/versions', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const proj = getProject(req.params.id);
  if (!proj || proj.sessionId !== sessionId) {
    return res.status(404).json({ error: 'Project not found' });
  }
  const actorRaw = typeof req.query.actor === 'string' ? req.query.actor : undefined;
  const actor: VersionActor | undefined =
    actorRaw === 'user' || actorRaw === 'agent' ? actorRaw : undefined;
  const blockId = typeof req.query.blockId === 'string' && req.query.blockId.trim()
    ? req.query.blockId.trim()
    : undefined;
  const checkpointsOnly = req.query.checkpointsOnly === 'true';

  res.json(listProjectVersions(proj.id, { actor, blockId, checkpointsOnly }));
});

app.get('/api/projects/:id/versions/:versionId', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const proj = getProject(req.params.id);
  if (!proj || proj.sessionId !== sessionId) {
    return res.status(404).json({ error: 'Project not found' });
  }
  const detail = getProjectVersion(proj.id, req.params.versionId);
  if (!detail) return res.status(404).json({ error: 'Version not found' });
  res.json(detail);
});

app.post('/api/projects/:id/checkpoints', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const proj = getProject(req.params.id);
  if (!proj || proj.sessionId !== sessionId) {
    return res.status(404).json({ error: 'Project not found' });
  }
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
    broadcastSessionUpdate(proj.sessionId, 'ui:checkpoint');
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.post('/api/projects/:id/versions/:versionId/restore', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const proj = getProject(req.params.id);
  if (!proj || proj.sessionId !== sessionId) {
    return res.status(404).json({ error: 'Project not found' });
  }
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
    broadcastSessionUpdate(
      proj.sessionId,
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

app.post('/api/projects/:id/versions/:versionId/branch', (req, res) => {
  const sessionId = requireSessionId(req, res);
  if (!sessionId) return;
  const proj = getProject(req.params.id);
  if (!proj || proj.sessionId !== sessionId) {
    return res.status(404).json({ error: 'Project not found' });
  }
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name : undefined;
    const created = branchProjectFromVersion(sessionId, proj.id, req.params.versionId, name);
    broadcastSessionUpdate(sessionId, 'ui:branch_version');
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

// --- MCP Streamable HTTP Endpoint (/mcp, /mcp?project=<id>, or /mcp?session=<key>) ---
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
