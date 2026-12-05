/**
 * Optimistic-concurrency bookkeeping for the browser.
 *
 * Every change to a project's content must say which project version it is based on (the
 * server rejects it otherwise). The version arrives as an opaque, signed token; the browser
 * only ever echoes the newest one it has seen. Tokens carry their number as a prefix
 * (`<n>.<signature>`) purely so the client can tell which of two is newer: the server, not the
 * client, decides whether a token is acceptable.
 */

export function tokenNumber(token: string | null | undefined): number | null {
  const m = /^(\d+)\./.exec(token ?? '');
  return m ? Number(m[1]) : null;
}

export class VersionTracker {
  private latest = new Map<string, string>();

  /** Remembers `token` unless an equal or newer one is already known. Returns whether it was kept. */
  note(projectId: string, token: string | null | undefined): boolean {
    const n = tokenNumber(token);
    if (n === null || !token) return false;
    const have = tokenNumber(this.latest.get(projectId));
    if (have !== null && have >= n) return false;
    this.latest.set(projectId, token);
    return true;
  }

  get(projectId: string): string | undefined {
    return this.latest.get(projectId);
  }

  forget(projectId: string): void {
    this.latest.delete(projectId);
  }
}

/** Runs async jobs one at a time per key, so each write is based on the previous write's result. */
export class SerialQueue {
  private tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, job: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const result = prev.then(job, job);
    const tail = result.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
}

/** Which requests carry `If-Match`: changes to a project's content (not session, checkpoint or branch calls). */
export function projectIdForVersionedWrite(method: string, url: string): string | null {
  if (method === 'GET' || method === 'HEAD') return null;
  const m = /^\/api\/projects\/([a-zA-Z0-9_-]{1,64})(\/[^?]*)?(?:\?.*)?$/.exec(url);
  if (!m) return null;
  const rest = m[2] ?? '';
  if (/^\/session(\/|$)/.test(rest)) return null;
  if (rest === '/checkpoints') return null;
  if (/^\/versions\/[^/]+\/branch$/.test(rest)) return null;
  // Todos are not project content: they carry their own per-todo version (never the project token).
  if (/^\/todos(\/|$)/.test(rest)) return null;
  return decodeURIComponent(m[1]);
}
