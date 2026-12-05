/**
 * Fractional ordering keys for todos, shared by the server (authoritative) and the browser
 * (optimistic moves), so both compute the same key for the same neighbours.
 *
 * Keys are strings over a 62-character alphabet in ASCII order, read as fractions 0.k1k2k3...
 * A key never ends in the lowest digit, so there is always room between two keys. Moving a todo
 * writes one row: its new key sorts strictly between its two neighbours. Todos sort by
 * (key, id) in plain code-unit order (the database column is COLLATE "C").
 */

/** Where a todo goes in the project-wide order. Default (nothing given) = the end. */
export interface TodoPlacement {
  afterId?: string;
  beforeId?: string;
  to?: 'start' | 'end';
}

export class PlacementError extends Error {
  constructor(
    message: string,
    public readonly kind: 'not_found' | 'order'
  ) {
    super(message);
    this.name = 'PlacementError';
  }
}

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? '0') === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const da = a ? DIGITS.indexOf(a[0]) : 0;
  const db = b !== null ? DIGITS.indexOf(b[0]) : DIGITS.length;
  if (db - da > 1) return DIGITS[Math.round(0.5 * (da + db))];
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[da] + midpoint(a.slice(1), null);
}

/** A key strictly between `lo` and `hi` (either may be null = open end). Requires lo < hi. */
export function keyBetween(lo: string | null, hi: string | null): string {
  if (lo !== null && hi !== null && lo >= hi) {
    throw new PlacementError('Cannot place a todo between keys that are not in order.', 'order');
  }
  if (lo === null && hi === null) return 'V';
  return midpoint(lo ?? '', hi);
}

export interface KeyedId {
  id: string;
  key: string;
}

/** Orders by (key, id), the same order the database returns. */
export function compareKeyed(a: KeyedId, b: KeyedId): number {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The key for a todo placed as asked among `others`: every todo except the one being placed,
 * already in (key, id) order.
 */
export function placementKey(others: KeyedId[], placement: TodoPlacement): string {
  const at = (id: string): number => {
    const i = others.findIndex((o) => o.id === id);
    if (i < 0) throw new PlacementError(`Todo "${id}" was not found in this project.`, 'not_found');
    return i;
  };
  let lo: string | null;
  let hi: string | null;
  if (placement.afterId && placement.beforeId) {
    lo = others[at(placement.afterId)].key;
    hi = others[at(placement.beforeId)].key;
  } else if (placement.afterId) {
    const i = at(placement.afterId);
    lo = others[i].key;
    hi = others[i + 1]?.key ?? null;
  } else if (placement.beforeId) {
    const i = at(placement.beforeId);
    hi = others[i].key;
    lo = others[i - 1]?.key ?? null;
  } else if (placement.to === 'start') {
    lo = null;
    hi = others[0]?.key ?? null;
  } else {
    lo = others[others.length - 1]?.key ?? null;
    hi = null;
  }
  return keyBetween(lo, hi);
}
