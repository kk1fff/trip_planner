import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  DATA_DIR,
  DB_PATH,
  closeDatabase,
  createBlock,
  createProject,
  deleteBlock,
  deleteDayHotel,
  deleteProject,
  ensureSession,
  getBlock,
  getHotel,
  getProject,
  getSnapshot,
  listProjects,
  replaceProjectPlan,
  sanitizeSessionId,
  updateBlock,
  updateProject,
  updateSessionState,
  upsertDayHotel,
} from './db.js';
import { broadcastSessionUpdate, getSseStats, registerSseClient } from './events.js';
import { fetchOsrmMultiRoute, geocodeLocation } from './geo.js';
import { createTripPlannerMcpServer } from './mcp.js';
import type { TravelMode } from '../shared/types.js';

const PORT = Number(process.env.PORT || 3001);
const ALLOWED_TRAVEL_MODES = new Set<TravelMode>(['transit', 'walking', 'driving', 'bicycling']);
const app = express();

app.use(cors());
app.use(express.json({ limit: '2mb' }));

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
    const updated = updateProject(req.params.id, req.body ?? {});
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
    const result = replaceProjectPlan(req.params.id, req.body);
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
    const block = createBlock({
      ...req.body,
      projectId: proj.id,
      updatedBy: 'user',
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
    const updated = updateBlock(req.params.id, {
      ...req.body,
      updatedBy: req.body?.updatedBy ?? 'user',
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
  const result = deleteBlock(req.params.id);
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
    const hotel = upsertDayHotel({
      ...req.body,
      projectId: proj.id,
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
  const resDel = deleteDayHotel(req.params.id);
  if (resDel.sessionId) broadcastSessionUpdate(resDel.sessionId, 'ui:delete_hotel');
  res.json({ deleted: resDel.deleted });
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

// --- MCP Streamable HTTP Endpoint (/mcp or /mcp?session=<key>) ---
app.post('/mcp', async (req, res) => {
  const rawQuerySession =
    typeof req.query.session === 'string'
      ? req.query.session
      : typeof req.headers['x-session-id'] === 'string'
        ? req.headers['x-session-id']
        : undefined;

  const mcpServer = createTripPlannerMcpServer(rawQuerySession);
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
