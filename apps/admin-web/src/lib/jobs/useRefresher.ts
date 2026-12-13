'use client';

/** A Refresher for a component: it reads while mounted, stops when the tab is hidden or the browser offline, and reads once when either is back. */
import { useEffect, useRef, useState } from 'react';
import { Refresher } from './refresher';

export const canRead = (): boolean => document.visibilityState !== 'hidden' && navigator.onLine !== false;

export function useRefresher({ run, gapMs, live, enabled = true }: { run: () => Promise<void>; gapMs: number; live: boolean; enabled?: boolean }): Refresher {
  const latest = useRef({ run, enabled });
  useEffect(() => {
    latest.current = { run, enabled };
  });
  const [refresher] = useState(() => new Refresher({ run: () => latest.current.run(), gapMs, ready: () => latest.current.enabled && canRead() }));

  useEffect(() => {
    refresher.start();
    const back = () => {
      if (canRead()) refresher.now();
    };
    document.addEventListener('visibilitychange', back);
    window.addEventListener('online', back);
    return () => {
      refresher.stop();
      document.removeEventListener('visibilitychange', back);
      window.removeEventListener('online', back);
    };
  }, [refresher]);
  useEffect(() => refresher.setLive(live), [refresher, live]);
  return refresher;
}
