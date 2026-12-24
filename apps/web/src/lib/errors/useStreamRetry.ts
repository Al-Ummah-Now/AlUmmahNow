import { useEffect, useRef, useState } from 'react';
import { isBrokenStreamError, streamRetryStorage, takeStreamRetry, type StreamRetryLoad } from '@al-ummah/shared-types';
import { isReloadHeld } from '@/lib/version-skew/recovery';
import { isLeavingPage } from './leaving';

/** How long a page that is being left may take to go before its error counts after all. */
const LEAVING_WAIT_MS = 8_000;
/** A load that has brought nothing by now: the error shows, with its Retry. */
const GIVE_UP_MS = 20_000;
/**
 * Without the Navigation API nothing says that the page is being left, and loading it again could bring the person
 * back to it: a page that is going is gone by then (as in version-skew/recovery.ts).
 */
const UNSURE_WAIT_MS = 1_500;

/** `idle`: nothing shows yet (the page may be going away); `retrying`: it is loading again; `shown`: the error shows. */
export type StreamRetryPhase = 'idle' | 'retrying' | 'shown';

/**
 * An error boundary's answer to page data that broke off (shared-types error-reporting/page-stream.ts): loads the
 * page again by itself once, then lets the error show. Every other error shows at once. `retry` is Next's: it asks
 * the server again and keeps the layouts and what is typed in them. `load` is `document` in global-error, whose `retry`
 * loads the whole document. Never by itself while an upload runs.
 * apps/admin-web/src/lib/errors/useStreamRetry.ts is a copy: keep them in step.
 */
export function useStreamRetry(error: unknown, retry: (() => void) | undefined, onRetry: (error: unknown) => void, load: StreamRetryLoad = 'page'): StreamRetryPhase {
  const broken = isBrokenStreamError(error);
  // Kept with its error: the boundary stays mounted when the load it asked for fails too, with that load's error
  const [state, setState] = useState<{ error: unknown; phase: StreamRetryPhase } | null>(null);
  const latest = useRef({ retry, onRetry });
  useEffect(() => {
    latest.current = { retry, onRetry };
  });

  useEffect(() => {
    if (!broken) return undefined;
    let timer = 0;
    const show = () => setState({ error, phase: 'shown' });
    const loadAgain = () => {
      const again = latest.current.retry;
      if (!again || isReloadHeld() || !navigator.onLine || !takeStreamRetry(streamRetryStorage(), window.location.pathname, Date.now(), load)) return show();
      setState({ error, phase: 'retrying' });
      latest.current.onRetry(error);
      timer = window.setTimeout(show, GIVE_UP_MS);
      again();
    };
    timer = window.setTimeout(loadAgain, isLeavingPage() ? LEAVING_WAIT_MS : 'navigation' in window ? 0 : UNSURE_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [error, broken, load]);

  if (!broken) return 'shown';
  return state && state.error === error ? state.phase : 'idle';
}
