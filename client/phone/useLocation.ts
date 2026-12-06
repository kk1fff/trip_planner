import { useCallback, useEffect, useState } from 'react';
import type { Fix, LocationState } from './presence';

const KEY = (projectId: string) => `tc.phone.location.${projectId}`;

export function loadLocationPref(projectId: string): boolean {
  try {
    return localStorage.getItem(KEY(projectId)) === 'on';
  } catch {
    return false;
  }
}

function saveLocationPref(projectId: string, on: boolean): void {
  try {
    localStorage.setItem(KEY(projectId), on ? 'on' : 'off');
  } catch {
    // not persisted: the switch still works for this visit
  }
}

/**
 * Opt-in position sharing. Nothing is requested until the user turns the switch on (that is when
 * the browser asks). While on, the position is watched only while the app is visible, with a
 * coarse accuracy and a long cache so it is cheap on battery.
 */
export function useLocationSharing(projectId: string) {
  const [enabled, setEnabled] = useState(() => loadLocationPref(projectId));
  const [state, setState] = useState<LocationState>('off');
  const [fix, setFix] = useState<Fix | null>(null);
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible');

  useEffect(() => {
    const on = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);

  useEffect(() => {
    if (!enabled) {
      setState('off');
      setFix(null);
      return;
    }
    if (!('geolocation' in navigator)) {
      setState('unavailable');
      return;
    }
    if (!visible) return; // keep the last fix; do not watch in the background
    const id = navigator.geolocation.watchPosition(
      (p) => {
        setState('granted');
        const next: Fix = { lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: Number.isFinite(p.coords.accuracy) ? p.coords.accuracy : null, at: p.timestamp || Date.now() };
        // Same reading again: keep the old object so nothing re-renders.
        setFix((f) => (f && f.lat === next.lat && f.lng === next.lng && f.accuracyM === next.accuracyM && f.at === next.at ? f : next));
      },
      (err) => {
        // 1 = the user or browser said no; 2/3 = no position right now (no signal, timeout).
        setState(err.code === 1 ? 'denied' : 'unavailable');
        if (err.code === 1) setFix(null);
      },
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: 30_000 }
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [enabled, visible]);

  const set = useCallback(
    (on: boolean) => {
      saveLocationPref(projectId, on);
      setEnabled(on);
    },
    [projectId]
  );

  return { enabled, state, fix, set };
}
