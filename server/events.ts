import type { Response } from 'express';
import { getSnapshot, sanitizeSessionId } from './db.js';

const sessionClients = new Map<string, Set<Response>>();

export function registerSseClient(rawSessionId: string, res: Response, preferredTz?: string): void {
  const sessionId = sanitizeSessionId(rawSessionId);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let set = sessionClients.get(sessionId);
  if (!set) {
    set = new Set();
    sessionClients.set(sessionId, set);
  }
  set.add(res);

  const initial = JSON.stringify({
    type: 'snapshot',
    reason: 'init',
    payload: getSnapshot(sessionId, preferredTz),
  });
  res.write(`data: ${initial}\n\n`);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(heartbeat);
      removeClient(sessionId, res);
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  }, 25000);

  res.on('close', () => {
    clearInterval(heartbeat);
    removeClient(sessionId, res);
  });
}

function removeClient(sessionId: string, res: Response): void {
  const set = sessionClients.get(sessionId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) {
    sessionClients.delete(sessionId);
  }
}

export function broadcastSessionUpdate(rawSessionId: string, reason: string): void {
  const sessionId = sanitizeSessionId(rawSessionId);
  const set = sessionClients.get(sessionId);
  if (!set || set.size === 0) return;

  const msg = JSON.stringify({
    type: 'snapshot',
    reason,
    payload: getSnapshot(sessionId),
  });

  for (const res of set) {
    try {
      res.write(`data: ${msg}\n\n`);
    } catch {
      removeClient(sessionId, res);
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  }
}

export function getSseStats(): { totalClients: number; activeSessions: number } {
  let totalClients = 0;
  for (const set of sessionClients.values()) {
    totalClients += set.size;
  }
  return { totalClients, activeSessions: sessionClients.size };
}
