/**
 * When a waiting upload should try again at once: the internet came back, the connection changed, or
 * the person looks at the page again.
 */
import { browserConnection } from './line';

export type WakeReason = 'online' | 'offline' | 'look';

/** Calls `onWake` on each of these; returns the function that stops it. */
export function onNetworkWake(onWake: (reason: WakeReason) => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const online = () => onWake('online');
  const offline = () => onWake('offline');
  const look = () => {
    if (document.visibilityState !== 'hidden') onWake('look');
  };
  const connection = browserConnection();
  window.addEventListener('online', online);
  window.addEventListener('offline', offline);
  window.addEventListener('focus', look);
  window.addEventListener('pageshow', look);
  document.addEventListener('visibilitychange', look);
  connection?.addEventListener?.('change', look);
  return () => {
    window.removeEventListener('online', online);
    window.removeEventListener('offline', offline);
    window.removeEventListener('focus', look);
    window.removeEventListener('pageshow', look);
    document.removeEventListener('visibilitychange', look);
    connection?.removeEventListener?.('change', look);
  };
}

/** The browser is sure there is no internet (true says nothing: a dead line often counts as online). */
export function browserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** The waits between tries: quick ones for a short break, then up to five minutes apart, without an end. */
export const RETRY_WAITS_MS: readonly number[] = [0, 1_000, 4_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000];
/** The break is told ("Waiting for internet") from this try on: a short one passes unseen. */
export const TOLD_FROM_TRY = 3;

/** No connection comes about at all: the server is not asked by it, and a line that comes and goes is up only for a while. */
export const NO_CONNECTION_WAIT_MS = 20_000;

/** ±25 %, so many uploads that broke together do not come back together. */
export function retryWaitMs(tries: number, random: () => number = Math.random, noConnection = false): number {
  const wait = RETRY_WAITS_MS[Math.min(tries, RETRY_WAITS_MS.length - 1)];
  const base = noConnection ? Math.min(wait, NO_CONNECTION_WAIT_MS) : wait;
  return Math.round(base * (0.75 + random() * 0.5));
}

/** Waits, but no longer than until the internet is back or the page is looked at. `stop` ends it too. */
export function waitForRetry(ms: number, stop?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (stop?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      off();
      stop?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const off = onNetworkWake((reason) => {
      if (reason !== 'offline') done();
    });
    stop?.addEventListener('abort', done);
  });
}

/** A failed call that says nothing about the request itself: no answer, too busy, or the server is down. */
export function isTransientStatus(status: number | undefined | null): boolean {
  return !status || status === 408 || status === 425 || status === 429 || status >= 500;
}
