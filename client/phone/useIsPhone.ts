import { useSyncExternalStore } from 'react';

/** Below Tailwind's `md` breakpoint (768px): the same cut-off the desktop layout uses. */
export const PHONE_QUERY = '(max-width: 767px)';

function subscribe(cb: () => void): () => void {
  const mq = window.matchMedia(PHONE_QUERY);
  mq.addEventListener('change', cb);
  return () => mq.removeEventListener('change', cb);
}

export function useIsPhone(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(PHONE_QUERY).matches,
    () => false
  );
}
