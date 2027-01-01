'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { rememberClosed } from '@/lib/open-in-app/cookie';
import type { OpenInApp } from '@/lib/open-in-app/eligible';

/** A press that is still on the page after this led nowhere */
export const MISSED_AFTER_MS = 1_500;

interface OpenInAppValue {
  app: OpenInApp;
  /** The page whose press led nowhere, by its path */
  missed: string | null;
  pressed: (path: string) => void;
  close: () => void;
}

const OpenInAppContext = createContext<OpenInAppValue | null>(null);

/** Null where no bar belongs: another device, a brand without the app, closed, an embed. */
export const useOpenInApp = (): OpenInAppValue | null => useContext(OpenInAppContext);

/**
 * The server's answer for this visitor (lib/open-in-app/eligible.ts), and what they did with the bar. Kept here because the
 * placeholder's bar and the loaded page's are two elements.
 */
export function OpenInAppProvider({ app, children }: { app: OpenInApp | null; children: React.ReactNode }) {
  const [closed, setClosed] = useState(false);
  const [missed, setMissed] = useState<string | null>(null);
  const stopWatching = useRef<(() => void) | null>(null);
  useEffect(() => () => stopWatching.current?.(), []);

  const pressed = useCallback((path: string) => {
    stopWatching.current?.();
    setMissed(null);
    // Something opened over the page, even if the visitor is back before the time is up
    let left = false;
    const onChange = () => { left ||= document.visibilityState === 'hidden'; };
    document.addEventListener('visibilitychange', onChange);
    const stop = () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onChange);
      stopWatching.current = null;
    };
    const timer = window.setTimeout(() => {
      stop();
      if (!left && document.visibilityState === 'visible') setMissed(path);
    }, MISSED_AFTER_MS);
    stopWatching.current = stop;
  }, []);

  const close = useCallback(() => {
    rememberClosed();
    setClosed(true);
  }, []);

  const value = useMemo(() => (app && !closed ? { app, missed, pressed, close } : null), [app, closed, missed, pressed, close]);
  return <OpenInAppContext.Provider value={value}>{children}</OpenInAppContext.Provider>;
}
