import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { SESSION_TTL_MS } from './domain/common.js';
import { readSecret } from './store/index.js';
import type { SessionState } from '../shared/types.js';

/**
 * Browser session cookies.
 *
 * A browser session is identified by a cookie `tc_s_<projectId>` whose value is
 * `<sessionId>.<hmac>`. The HMAC is bound to BOTH the session id and the project id, so the
 * (UI-visible) session id alone — which MCP agents use — cannot be used to impersonate the
 * browser, and a cookie cannot be replayed against another project.
 * The cookie is HttpOnly (never readable from JS) and the session id is never put in a URL.
 */

/**
 * The signing secret. `SESSION_SECRET_FILE` is read as raw bytes (so the legacy `data/session_secret`
 * file keeps existing cookies valid); `SESSION_SECRET` is read as UTF-8. Production requires one;
 * development falls back to an ephemeral random secret (cookies reset on restart).
 */
function loadSecret(): Buffer {
  const file = process.env.SESSION_SECRET_FILE;
  if (file) {
    const raw = readSecret(process.env, 'SESSION_SECRET', { raw: true });
    const bytes = Buffer.from(raw ?? '', 'latin1');
    if (bytes.length >= 16) return bytes;
    throw new Error(`SESSION_SECRET_FILE (${file}) must contain at least 16 bytes.`);
  }
  const fromEnv = process.env.SESSION_SECRET;
  if (fromEnv && fromEnv.length >= 16) return Buffer.from(fromEnv, 'utf8');
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SESSION_SECRET (or SESSION_SECRET_FILE) is required in production (at least 16 characters).');
  }
  console.warn('SESSION_SECRET is not set: using an ephemeral secret (sessions reset on restart).');
  return crypto.randomBytes(48);
}

let cachedSecret: Buffer | null = null;
/** Resolves the secret once; call at startup so a missing secret fails fast. */
export function getSecret(): Buffer {
  return (cachedSecret ??= loadSecret());
}

function sign(sessionId: string, projectId: string): string {
  return crypto
    .createHmac('sha256', getSecret())
    .update(`${projectId}\n${sessionId}`)
    .digest('base64url');
}

export function cookieName(projectId: string): string {
  return `tc_s_${projectId}`;
}

export function makeSessionToken(sessionId: string, projectId: string): string {
  return `${sessionId}.${sign(sessionId, projectId)}`;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && !(k in out)) out[k] = v;
  }
  return out;
}

/** Returns the live session proven by this request's cookie for `projectId`, else null. */
export async function sessionFromCookie(
  req: Request,
  projectId: string,
  getSession: (id: string) => Promise<SessionState | null>
): Promise<SessionState | null> {
  const token = parseCookies(req.headers.cookie)[cookieName(projectId)];
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const sessionId = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(sign(sessionId, projectId));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  const sess = await getSession(sessionId);
  if (!sess || sess.projectId !== projectId) return null;
  return sess;
}

export function setSessionCookie(
  req: Request,
  res: Response,
  projectId: string,
  sessionId: string
): void {
  const attrs = [
    `${cookieName(projectId)}=${makeSessionToken(sessionId, projectId)}`,
    'Path=/api',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (req.secure) attrs.push('Secure');
  res.append('Set-Cookie', attrs.join('; '));
}

// --- Project version tokens (design doc, section 7) ---

/**
 * What clients and agents send back as the base of a write. Opaque and signed, so a version
 * number cannot be invented or reused across projects. The store only ever sees the plain
 * integer; `verifyVersionToken` is the single place a request becomes a precondition.
 */
export function mintVersionToken(projectId: string, version: number): string {
  const mac = crypto
    .createHmac('sha256', getSecret())
    .update(`ver\n${projectId}\n${version}`)
    .digest('base64url')
    .slice(0, 22);
  return `${version}.${mac}`;
}

/** Returns the plain version for a valid token of this project, else null. */
export function verifyVersionToken(projectId: string, token: unknown): number | null {
  if (typeof token !== 'string') return null;
  const trimmed = token.trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1');
  const dot = trimmed.indexOf('.');
  if (dot <= 0) return null;
  const numStr = trimmed.slice(0, dot);
  if (!/^\d{1,15}$/.test(numStr)) return null;
  const expected = Buffer.from(mintVersionToken(projectId, Number(numStr)));
  const given = Buffer.from(trimmed);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  return Number(numStr);
}
