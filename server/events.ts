import type { Response } from 'express';
import type { AppSnapshot } from '../shared/types.js';

interface SseClient {
  res: Response;
  sessionId: string;
}

export interface EventHubDeps {
  getSnapshot(sessionId: string): Promise<AppSnapshot>;
  touchSession(sessionId: string): Promise<boolean>;
}

/**
 * Live sync to browsers (SSE). In-process for now (single instance); the interface is the seam
 * for a Postgres LISTEN/NOTIFY implementation later (design doc, section 9).
 */
export function createEventHub(deps: EventHubDeps) {
  // projectId -> connected browser clients (each bound to its own session)
  const projectClients = new Map<string, Set<SseClient>>();

  function removeClient(projectId: string, client: SseClient): void {
    const set = projectClients.get(projectId);
    if (!set) return;
    set.delete(client);
    if (set.size === 0) projectClients.delete(projectId);
  }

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

  async function snapshotMessage(sessionId: string, reason: string): Promise<string | null> {
    try {
      return JSON.stringify({ type: 'snapshot', reason, payload: await deps.getSnapshot(sessionId) });
    } catch {
      return null;
    }
  }

  function registerSseClient(projectId: string, sessionId: string, res: Response): void {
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

    void snapshotMessage(sessionId, 'init').then((initial) => {
      if (initial) send(client, projectId, initial);
    });

    // An open browser stream means the user is present: keep their session alive.
    const heartbeat = setInterval(() => {
      void (async () => {
        let alive = false;
        try {
          alive = await deps.touchSession(sessionId);
        } catch {
          alive = true; // transient database trouble must not log the user out
        }
        if (!alive) {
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
      })();
    }, 25000);

    res.on('close', () => {
      clearInterval(heartbeat);
      removeClient(projectId, client);
    });
  }

  /** Pushes a fresh per-session snapshot to every browser connected to the project. */
  async function broadcastProjectUpdate(projectId: string, _reason: string): Promise<void> {
    const set = projectClients.get(projectId);
    if (!set || set.size === 0) return;
    await Promise.all(
      [...set].map(async (client) => {
        const msg = await snapshotMessage(client.sessionId, _reason);
        if (msg) send(client, projectId, msg);
      })
    );
  }

  /** Tells every browser on the project that it no longer exists, then closes their streams. */
  function broadcastProjectDeleted(projectId: string): void {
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
  async function broadcastSessionUpdate(projectId: string, sessionId: string, reason: string): Promise<void> {
    const set = projectClients.get(projectId);
    if (!set) return;
    for (const client of [...set]) {
      if (client.sessionId !== sessionId) continue;
      const msg = await snapshotMessage(sessionId, reason);
      if (msg) send(client, projectId, msg);
    }
  }

  function getSseStats(): { totalClients: number; activeProjects: number } {
    let totalClients = 0;
    for (const set of projectClients.values()) totalClients += set.size;
    return { totalClients, activeProjects: projectClients.size };
  }

  return {
    registerSseClient,
    broadcastProjectUpdate,
    broadcastProjectDeleted,
    broadcastSessionUpdate,
    getSseStats,
  };
}

export type EventHub = ReturnType<typeof createEventHub>;
