import type { MapDrawingStroke, MapViewportBounds } from '../../shared/types.js';
import { genId, requireFiniteCoord } from './common.js';

const MAX_SNAPSHOT_BASE64_LEN = 4_000_000;
const MAX_DRAWING_STROKES = 100;
const MAX_POINTS_PER_STROKE = 2000;
const SAFE_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

export function sniffSnapshotMimeType(b64: string): 'image/png' | 'image/jpeg' | null {
  try {
    const header = Buffer.from(b64.slice(0, 16), 'base64');
    if (header.length >= 8 && header.subarray(0, 8).equals(PNG_MAGIC)) return 'image/png';
    if (header.length >= 3 && header.subarray(0, 3).equals(JPEG_MAGIC)) return 'image/jpeg';
    return null;
  } catch {
    return null;
  }
}

function detectSnapshotMimeType(b64: string): 'image/png' | 'image/jpeg' | null {
  if (!b64 || b64.length > MAX_SNAPSHOT_BASE64_LEN || !/^[A-Za-z0-9+/=]+$/.test(b64)) return null;
  return sniffSnapshotMimeType(b64);
}

export function sanitizeDrawings(raw: unknown): MapDrawingStroke[] {
  if (!Array.isArray(raw)) return [];
  const out: MapDrawingStroke[] = [];
  for (const item of raw.slice(0, MAX_DRAWING_STROKES)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id =
      typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 64) : genId('strk');
    const color =
      typeof obj.color === 'string' && SAFE_COLOR_RE.test(obj.color.trim())
        ? obj.color.trim()
        : '#ef4444';
    if (!Array.isArray(obj.points)) continue;
    const pts: Array<[number, number]> = [];
    for (const pt of obj.points.slice(0, MAX_POINTS_PER_STROKE)) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      const lat = Number(pt[0]);
      const lng = Number(pt[1]);
      if (
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        lat >= -90 &&
        lat <= 90 &&
        lng >= -180 &&
        lng <= 180
      ) {
        pts.push([Number(lat.toFixed(6)), Number(lng.toFixed(6))]);
      }
    }
    if (pts.length >= 2) out.push({ id, color, points: pts });
  }
  return out;
}

export interface MapSnapshotInput {
  imageBase64: string;
  width: number;
  height: number;
  zoom: number;
  center: { lat: number; lng: number };
  bounds: MapViewportBounds;
  drawings: MapDrawingStroke[];
}

export interface NormalizedMapSnapshot {
  imageBase64: string;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  zoom: number;
  center: { lat: number; lng: number };
  bounds: MapViewportBounds;
  drawings: MapDrawingStroke[];
}

export function normalizeMapSnapshotInput(input: MapSnapshotInput): NormalizedMapSnapshot {
  const rawB64 = String(input.imageBase64 ?? '')
    .trim()
    .replace(/^data:image\/(png|jpeg|jpg);base64,/i, '')
    .trim();
  const mimeType = detectSnapshotMimeType(rawB64);
  if (!mimeType) throw new Error('Invalid or oversized PNG/JPEG snapshot payload.');

  const width = Math.max(1, Math.min(4096, Math.round(Number(input.width) || 0)));
  const height = Math.max(1, Math.min(4096, Math.round(Number(input.height) || 0)));
  const zoom = Number.isFinite(Number(input.zoom)) ? Number(input.zoom) : 12;

  const center = {
    lat: requireFiniteCoord(input.center?.lat, -90, 90, 'center.lat'),
    lng: requireFiniteCoord(input.center?.lng, -180, 180, 'center.lng'),
  };
  const bounds: MapViewportBounds = {
    north: requireFiniteCoord(input.bounds?.north, -90, 90, 'bounds.north'),
    south: requireFiniteCoord(input.bounds?.south, -90, 90, 'bounds.south'),
    east: requireFiniteCoord(input.bounds?.east, -180, 180, 'bounds.east'),
    west: requireFiniteCoord(input.bounds?.west, -180, 180, 'bounds.west'),
  };
  return {
    imageBase64: rawB64,
    mimeType,
    width,
    height,
    zoom,
    center,
    bounds,
    drawings: sanitizeDrawings(input.drawings),
  };
}
