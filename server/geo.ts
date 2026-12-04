import type { TravelMode } from '../shared/types.js';

export interface GeocodeResult {
  displayName: string;
  lat: number;
  lng: number;
}

export interface OsrmRouteResult {
  distanceMeters: number;
  durationSeconds: number;
  geometry: Array<[number, number]>; // [lat, lng] pairs for Leaflet
  mode: TravelMode;
}

const MAX_GEOCODE_CACHE = 500;
const geocodeCache = new Map<string, GeocodeResult[]>();

export async function geocodeLocation(query: string): Promise<GeocodeResult[]> {
  const key = query.trim().toLowerCase();
  if (!key) return [];
  const cached = geocodeCache.get(key);
  if (cached) return cached;

  const url = new URL(process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org/search');
  url.searchParams.set('q', query.trim());
  url.searchParams.set('format', 'json');
  url.searchParams.set('limit', '5');

  const res = await fetch(url.toString(), {
    headers: {
      'User-Agent': 'TripCanvas-MCP-TripPlanner/1.0 (local-app)',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    throw new Error(`Geocoding service returned ${res.status}`);
  }

  const data = (await res.json()) as Array<{
    display_name: string;
    lat: string;
    lon: string;
  }>;

  const results: GeocodeResult[] = data.map((item) => ({
    displayName: item.display_name,
    lat: Number(item.lat),
    lng: Number(item.lon),
  }));

  if (geocodeCache.size >= MAX_GEOCODE_CACHE) {
    const oldestKey = geocodeCache.keys().next().value;
    if (oldestKey !== undefined) geocodeCache.delete(oldestKey);
  }
  geocodeCache.set(key, results);
  return results;
}

export async function fetchOsrmMultiRoute(params: {
  points: Array<{ lat: number; lng: number }>;
  mode: TravelMode;
}): Promise<OsrmRouteResult | null> {
  if (params.points.length < 2) return null;
  const profileMap: Record<TravelMode, string> = {
    driving: 'driving',
    transit: 'driving',
    walking: 'foot',
    bicycling: 'bike',
  };
  const profile = profileMap[params.mode] || 'driving';
  const coords = params.points.map((p) => `${p.lng},${p.lat}`).join(';');
  const osrmBase = (process.env.OSRM_URL || 'https://router.project-osrm.org').replace(/\/+$/, '');
  const url = `${osrmBase}/route/v1/${profile}/${coords}?overview=full&geometries=geojson`;

  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'TripCanvas-MCP-TripPlanner/1.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      routes?: Array<{
        distance: number;
        duration: number;
        geometry?: { coordinates?: Array<[number, number]> };
      }>;
    };
    const route = data.routes?.[0];
    if (!route || !route.geometry?.coordinates) return null;

    return {
      distanceMeters: route.distance,
      durationSeconds: route.duration,
      geometry: route.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
      mode: params.mode,
    };
  } catch {
    return null;
  }
}
