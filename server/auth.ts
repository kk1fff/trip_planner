import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { DATA_DIR, SESSION_TTL_MS, getSession } from './db.js';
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

function loadSecret(): Buffer {
  const fromEnv = process.env.SESSION_SECRET;
  if (fromEnv && fromEnv.length >= 16) return Buffer.from(fromEnv, 'utf8');
  const file = path.join(DATA_DIR, 'session_secret');
  try {
    const existing = fs.readFileSync(file);
    if (existing.length >= 32) return existing;
  } catch {
    // fall through and create
  }
  const fresh = crypto.randomBytes(48);
  fs.writeFileSync(file, fresh, { mode: 0o600 });
  return fresh;
}

const SECRET = loadSecret();

function sign(sessionId: string, projectId: string): string {
  return crypto
    .createHmac('sha256', SECRET)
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
export function sessionFromCookie(req: Request, projectId: string): SessionState | null {
  const token = parseCookies(req.headers.cookie)[cookieName(projectId)];
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const sessionId = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(sign(sessionId, projectId));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  const sess = getSession(sessionId);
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
