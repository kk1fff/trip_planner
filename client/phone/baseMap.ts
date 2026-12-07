import L from 'leaflet';
import { setWorkerUrl } from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { maplibreGL } from '@maplibre/maplibre-gl-leaflet';

setWorkerUrl(maplibreWorkerUrl);

/** The same vector style the desktop map uses. */
export const OPENFREEMAP_LIBERTY_STYLE = 'https://tiles.openfreemap.org/styles/liberty';

function supportsWebGL2(): boolean {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

export interface BaseLayer {
  remove: () => void;
}

/**
 * Puts the same base map as the desktop under the pins: OpenFreeMap "Liberty" (vector, WebGL), falling back
 * to plain OpenStreetMap raster tiles when WebGL 2 is missing or the style fails to load (like the desktop).
 */
export function attachBaseLayer(map: L.Map): BaseLayer {
  let current: L.Layer | null = null;
  let gone = false;
  const addOsm = () => {
    if (gone) return;
    current = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, crossOrigin: 'anonymous' }).addTo(map);
  };
  const drop = () => {
    if (current && map.hasLayer(current)) map.removeLayer(current);
    current = null;
  };

  if (supportsWebGL2()) {
    try {
      const gl = maplibreGL({ style: OPENFREEMAP_LIBERTY_STYLE });
      gl.addTo(map);
      current = gl;
      let loaded = false;
      const glMap = gl.getMaplibreMap();
      glMap?.once('load', () => {
        loaded = true;
      });
      glMap?.on('error', () => {
        if (loaded || gone || current !== gl) return;
        drop();
        addOsm();
      });
    } catch {
      drop();
      addOsm();
    }
  } else {
    addOsm();
  }

  return {
    remove: () => {
      gone = true;
      drop();
    },
  };
}
