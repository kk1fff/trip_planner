import crypto from 'node:crypto';

/** Pure helpers shared by the store and the edge. No IO beyond randomness/clock. */

/** Session lifetime. Only browser (user) activity renews it; MCP calls never do. */
export const SESSION_TTL_MS =
  Math.max(1, Number(process.env.SESSION_TTL_DAYS) || 30) * 24 * 60 * 60 * 1000;

/** A highlight the agent set expires on its own after this long, so a forgotten one cannot linger. */
export const AGENT_FOCUS_TTL_MS = 2 * 60 * 60 * 1000;

export function nowIso(): string {
  return new Date().toISOString();
}

export function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function newSessionId(): string {
  return `sess_${crypto.randomBytes(16).toString('hex')}`;
}

const STRICT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function isValidId(raw: unknown): raw is string {
  return typeof raw === 'string' && STRICT_ID_RE.test(raw);
}

export function validateCoord(
  val: number | null | undefined,
  min: number,
  max: number,
  label: string
): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
    throw new Error(`Invalid ${label}: must be between ${min} and ${max}.`);
  }
  return val;
}

export function requireFiniteCoord(val: unknown, min: number, max: number, field: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`Invalid ${field}: expected finite number.`);
  }
  const checked = validateCoord(val, min, max, field);
  if (checked === null) {
    throw new Error(`Invalid ${field}: out of range.`);
  }
  return checked;
}
