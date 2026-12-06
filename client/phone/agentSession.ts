/** Helpers for handing this phone's session to an agent. */

export function mcpBaseUrl(loc: { origin: string; port: string } = window.location): string {
  // `vite dev` proxies nothing for /mcp: the API server answers on 3001.
  return loc.port === '5173' ? 'http://localhost:3001/mcp' : `${loc.origin}/mcp`;
}

export function mcpUrlForSession(sessionId: string, base = mcpBaseUrl()): string {
  return `${base}?session=${encodeURIComponent(sessionId)}`;
}

/** The text a user pastes into their agent: everything it needs, in plain words. */
export function buildAgentPrompt(sessionId: string, base = mcpBaseUrl()): string {
  return [
    `Use the trip-planner MCP server with sessionId "${sessionId}" (MCP address: ${mcpUrlForSession(sessionId, base)}).`,
    `I'm using TripCanvas on my phone. Call get_active_context to see what I'm looking at, what I've tapped, and where we are in the trip right now.`,
    `I can't edit on the phone, so you can make changes for me, but tell me what you're about to change and wait for my go-ahead.`,
  ].join('\n');
}

const COPIED_KEY = (projectId: string) => `tc.phone.copied.${projectId}`;

/** The id the user last copied or shared. If the live id differs, an agent holding the old one lost access. */
export function loadCopiedId(projectId: string): string | null {
  try {
    const v = localStorage.getItem(COPIED_KEY(projectId));
    return v && /^[a-zA-Z0-9_-]{1,64}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function clearCopiedId(projectId: string): void {
  try {
    localStorage.removeItem(COPIED_KEY(projectId));
  } catch {
    // ignore
  }
}

export function saveCopiedId(projectId: string, id: string): void {
  try {
    localStorage.setItem(COPIED_KEY(projectId), id);
  } catch {
    // ignore
  }
}

const KEY = (projectId: string) => `tc.phone.session.${projectId}`;

export function loadSessionId(projectId: string, storage?: Pick<Storage, 'getItem'>): string | null {
  try {
    const v = (storage ?? localStorage).getItem(KEY(projectId));
    return v && /^[a-zA-Z0-9_-]{1,64}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function saveSessionId(projectId: string, id: string, storage?: Pick<Storage, 'setItem'>): void {
  try {
    (storage ?? localStorage).setItem(KEY(projectId), id);
  } catch {
    // private mode / quota: the sheet still works, it just cannot notice a renewal
  }
}
