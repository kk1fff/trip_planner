import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  DATA_DIR,
  DB_PATH,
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
const app = express();

app.use(cors());
app.use(express.json({ limit: '2mb' }));

function extractSessionId(req: express.Request): string {
  const fromQuery = typeof req.query.session === 'string' ? req.query.session : undefined;
  const fromHeader = typeof req.headers['x-session-id'] === 'string' ? req.headers['x-session-id'] : undefined;
  const fromParam = typeof req.params.sessionId === 'string' ? req.params.sessionId : undefined;
  return sanitizeSessionId(fromParam ?? fromQuery ?? fromHeader);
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
  const sessionId = extractSessionId(req);
  const preferredTz = typeof req.query.tz === 'string' ? req.query.tz : undefined;
  registerSseClient(sessionId, res, preferredTz);
});

// --- Session Snapshot & State ---
app.get('/api/sessions/:sessionId/snapshot', (req, res) => {
  const sessionId = extractSessionId(req);
  const preferredTz = typeof req.query.tz === 'string' ? req.query.tz : undefined;
  res.json(getSnapshot(sessionId, preferredTz));
});

app.patch('/api/sessions/:sessionId/state', (req, res) => {
  try {
    const sessionId = extractSessionId(req);
    const updated = updateSessionState(sessionId, req.body ?? {});
    broadcastSessionUpdate(sessionId, 'ui:state');
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// --- Projects (Session-scoped) ---
app.get('/api/sessions/:sessionId/projects', (req, res) => {
  const sessionId = extractSessionId(req);
  ensureSession(sessionId);
  res.json(listProjects(sessionId));
});

app.post('/api/sessions/:sessionId/projects', (req, res) => {
  try {
    const sessionId = extractSessionId(req);
    ensureSession(sessionId);
    const project = createProject(sessionId, req.body ?? {});
    broadcastSessionUpdate(sessionId, 'ui:create_project');
    res.status(201).json(project);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

app.patch('/api/projects/:id', (req, res) => {
  const existing = getProject(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Project not found' });
  const updated = updateProject(req.params.id, req.body ?? {});
  broadcastSessionUpdate(existing.sessionId, 'ui:update_project');
  res.json(updated);
});

app.delete('/api/sessions/:sessionId/projects/:id', (req, res) => {
  const sessionId = extractSessionId(req);
  const ok = deleteProject(sessionId, req.params.id);
  if (!ok) return res.status(404).json({ error: 'Project not found' });
  broadcastSessionUpdate(sessionId, 'ui:delete_project');
  res.json({ deleted: true });
});

app.post('/api/projects/:id/plan', (req, res) => {
  try {
    const existing = getProject(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Project not found' });
    const result = replaceProjectPlan(req.params.id, req.body);
    broadcastSessionUpdate(existing.sessionId, 'ui:replace_plan');
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// --- Blocks (Activity & Transition) ---
app.post('/api/projects/:id/blocks', (req, res) => {
  try {
    const proj = getProject(req.params.id);
    if (!proj) return res.status(404).json({ error: 'Project not found' });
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
  const existing = getBlock(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Block not found' });
  const proj = getProject(existing.projectId);
  const updated = updateBlock(req.params.id, {
    ...req.body,
    updatedBy: req.body?.updatedBy ?? 'user',
  });
  if (proj) broadcastSessionUpdate(proj.sessionId, 'ui:update_block');
  res.json(updated);
});

app.delete('/api/blocks/:id', (req, res) => {
  const result = deleteBlock(req.params.id);
  if (!result.deleted) return res.status(404).json({ error: 'Block not found' });
  if (result.sessionId) broadcastSessionUpdate(result.sessionId, 'ui:delete_block');
  res.json({ deleted: true });
});

// --- Per-Day Start / End Hotels ---
app.put('/api/projects/:id/hotels', (req, res) => {
  try {
    const proj = getProject(req.params.id);
    if (!proj) return res.status(404).json({ error: 'Project not found' });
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
  const existing = getHotel(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Hotel not found' });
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
  const mode = (String(req.body?.mode ?? 'driving') as TravelMode);
  const valid = points.filter(
    (p: unknown): p is { lat: number; lng: number } =>
      typeof p === 'object' &&
      p !== null &&
      Number.isFinite((p as { lat?: unknown }).lat) &&
      Number.isFinite((p as { lng?: unknown }).lng)
  );
  if (valid.length < 2) {
    return res.status(400).json({ error: 'At least 2 coordinate points are required.' });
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

app.listen(PORT, '0.0.0.0', () => {
  console.log(`TripCanvas Server listening on http://localhost:${PORT}`);
  console.log(`MCP Streamable HTTP endpoint: http://localhost:${PORT}/mcp`);
  console.log(`SQLite database: ${DB_PATH}`);
});
