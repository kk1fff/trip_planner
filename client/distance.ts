export type DistanceUnit = 'metric' | 'imperial';

const EARTH_RADIUS_M = 6371008.8;
const toRad = (d: number) => (d * Math.PI) / 180;

/** Great-circle (straight-line) distance in metres. */
export function haversineMeters(a: [number, number], b: [number, number]): number {
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function roundTo(value: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

function formatLong(value: number, unit: string): string {
  const r1 = roundTo(value, 1);
  return r1 < 10 ? `${r1.toFixed(1)} ${unit}` : `${Math.round(value)} ${unit}`;
}

export function formatDistance(meters: number, unit: DistanceUnit): string {
  if (unit === 'imperial') {
    const feet = Math.round((meters * 3.28084) / 10) * 10;
    if (feet < 1000) return `${feet} ft`;
    return formatLong(meters / 1609.344, 'mi');
  }
  const m = Math.round(meters / 10) * 10;
  if (m < 1000) return `${m} m`;
  return formatLong(meters / 1000, 'km');
}

const STORAGE_KEY = 'tripcanvas_distance_unit';

export function loadDistanceUnit(): DistanceUnit {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'imperial' ? 'imperial' : 'metric';
  } catch {
    return 'metric';
  }
}

export function saveDistanceUnit(unit: DistanceUnit): void {
  try {
    localStorage.setItem(STORAGE_KEY, unit);
  } catch {
    /* storage unavailable */
  }
}
