import type { Response } from 'express';
import { getSnapshot, touchSession } from './db.js';

interface SseClient {
  res: Response;
  sessionId: string;
}

// projectId -> connected browser clients (each bound to its own session)
const projectClients = new Map<string, Set<SseClient>>();

function send(client: SseClient, projectId: string, msg: string): void {
  try {
    client.res.write(`data: ${msg}\n\n`);
  } catch {
    removeClient(projectId, client);
    try {
      client.res.end();
    } catch {
      // ignore
    }
  }
}

function snapshotMessage(sessionId: string, reason: string): string | null {
  try {
    return JSON.stringify({ type: 'snapshot', reason, payload: getSnapshot(sessionId) });
  } catch {
    return null;
  }
}

export function registerSseClient(projectId: string, sessionId: string, res: Response): void {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const client: SseClient = { res, sessionId };
  let set = projectClients.get(projectId);
  if (!set) {
    set = new Set();
    projectClients.set(projectId, set);
  }
  set.add(client);

  const initial = snapshotMessage(sessionId, 'init');
  if (initial) send(client, projectId, initial);

  // An open browser stream means the user is present: keep their session alive.
  const heartbeat = setInterval(() => {
    if (!touchSession(sessionId)) {
      send(client, projectId, JSON.stringify({ type: 'session_expired' }));
      clearInterval(heartbeat);
      removeClient(projectId, client);
      try {
        res.end();
      } catch {
        // ignore
      }
      return;
    }
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(heartbeat);
      removeClient(projectId, client);
    }
  }, 25000);

  res.on('close', () => {
    clearInterval(heartbeat);
    removeClient(projectId, client);
  });
}

function removeClient(projectId: string, client: SseClient): void {
  const set = projectClients.get(projectId);
  if (!set) return;
  set.delete(client);
  if (set.size === 0) projectClients.delete(projectId);
}

/** Pushes a fresh per-session snapshot to every browser connected to the project. */
export function broadcastProjectUpdate(projectId: string, reason: string): void {
  const set = projectClients.get(projectId);
  if (!set || set.size === 0) return;
  for (const client of [...set]) {
    const msg = snapshotMessage(client.sessionId, reason);
    if (msg) send(client, projectId, msg);
  }
}

/** Tells every browser on the project that it no longer exists, then closes their streams. */
export function broadcastProjectDeleted(projectId: string): void {
  const set = projectClients.get(projectId);
  if (!set) return;
  for (const client of [...set]) {
    send(client, projectId, JSON.stringify({ type: 'project_deleted' }));
    try {
      client.res.end();
    } catch {
      // ignore
    }
  }
  projectClients.delete(projectId);
}

/** Pushes a fresh snapshot only to the browser(s) of a single session. */
export function broadcastSessionUpdate(projectId: string, sessionId: string, reason: string): void {
  const set = projectClients.get(projectId);
  if (!set) return;
  for (const client of [...set]) {
    if (client.sessionId !== sessionId) continue;
    const msg = snapshotMessage(sessionId, reason);
    if (msg) send(client, projectId, msg);
  }
}

export function getSseStats(): { totalClients: number; activeProjects: number } {
  let totalClients = 0;
  for (const set of projectClients.values()) totalClients += set.size;
  return { totalClients, activeProjects: projectClients.size };
}
