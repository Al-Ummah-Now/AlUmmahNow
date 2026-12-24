/**
 * A page's own data stream that breaks off (web and admin-web, in the browser).
 *
 * Next streams every page as React data: inside the document on a full load, as a fetch on a move inside the app and
 * on `router.refresh()`. When the connection drops part way, React throws the reader's error into the page and the
 * error boundary replaces it. Next's `reset` renders the same broken data again, so only a new load helps.
 *
 * - A refresh of the page in use is read to its end before React sees it, and asked for once more if it breaks
 *   (replayBrokenRefreshes): the page, and what was typed into it, stays.
 * - Anything else reaches the boundary, which loads the page again by itself once (takeStreamRetry), then shows the
 *   error with its Retry.
 * - The broken answer's metadata (title, tags) renders in Next's `Head`, outside every page boundary, and can throw
 *   into global-error even after the page's second answer came whole. The layouts are gone by then, so that boundary
 *   loads the document, once too.
 */
import { isNetworkError, messageOf } from './classify';

/**
 * The page's data broke off while it was read. "Connection closed." is React's own error for data that ended early (a
 * document that was cut, in Firefox); a production build says only its number, 412.
 */
export function isBrokenStreamError(error: unknown): boolean {
  return isNetworkError(error) || /^(Connection closed\.$|Minified React error #412;)/.test(messageOf(error));
}

type RetryStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** What loads again: the page's data (its boundary), or the whole document (the root one). Each has its own one load. */
export type StreamRetryLoad = 'page' | 'document';

const RETRY_KEYS: Record<StreamRetryLoad, string> = { page: 'aun:page-stream-retry', document: 'aun:page-stream-retry:document' };
/** A page that breaks again within this of its automatic load shows the error instead of loading for ever */
export const STREAM_RETRY_WINDOW_MS = 60_000;

/** This tab's storage, where the last automatic load is kept (null: blocked) */
export function streamRetryStorage(): RetryStorage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Whether this page may load again by itself now, and notes that it did. In session storage, so it holds across a
 * reload of the document; without storage nothing would stop a loop, so the answer is no.
 */
export function takeStreamRetry(storage: RetryStorage | null, path: string, now = Date.now(), load: StreamRetryLoad = 'page'): boolean {
  try {
    if (!storage) return false;
    const last = JSON.parse(storage.getItem(RETRY_KEYS[load]) ?? 'null') as { path?: string; at?: number } | null;
    if (last?.path === path && typeof last.at === 'number' && now - last.at < STREAM_RETRY_WINDOW_MS) return false;
    storage.setItem(RETRY_KEYS[load], JSON.stringify({ path, at: now }));
    return true;
  } catch {
    return false;
  }
}

/** A refresh of the page in use: Next's data request for the address the page is already at, not a prefetch. */
function isRefresh(input: RequestInfo | URL, init: RequestInit | undefined, location: Location): boolean {
  const request = typeof input === 'object' && 'headers' in input ? input : undefined;
  if ((init?.method ?? request?.method ?? 'GET').toUpperCase() !== 'GET') return false;
  const headers = new Headers(init?.headers ?? request?.headers);
  if (headers.get('rsc') !== '1' || headers.has('next-router-prefetch') || headers.has('next-hmr-refresh')) return false;
  const url = new URL(request ? request.url : String(input), location.href);
  url.searchParams.delete('_rsc');
  const here = new URL(location.href);
  return url.origin === here.origin && url.pathname === here.pathname && url.searchParams.toString() === here.searchParams.toString();
}

/** Everything a body gave, and the error that ended it (none: complete) */
async function readBody(body: ReadableStream<Uint8Array>): Promise<{ chunks: Uint8Array[]; error?: unknown }> {
  const chunks: Uint8Array[] = [];
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { chunks };
      chunks.push(value);
    }
  } catch (error) {
    return { chunks, error };
  }
}

/** The answer again with what was read of its body, ending as it ended */
function answerWith(res: Response, read: { chunks: Uint8Array[]; error?: unknown }): Response {
  const chunks = [...read.chunks];
  // One chunk per read: an error drops what is still queued, and Next would take an answer without its first part for
  // none at all and load the whole document
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else if ('error' in read) controller.error(read.error);
      else controller.close();
    },
  }, { highWaterMark: 0 });
  const copy = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  // Next reads both, and a new Response has neither
  Object.defineProperty(copy, 'url', { value: res.url });
  Object.defineProperty(copy, 'redirected', { value: res.redirected });
  return copy;
}

export interface ReplayOptions {
  /** A refresh broke; `recovered`: the second request brought it whole, and the person saw nothing */
  onBroken: (error: unknown, recovered: boolean) => void;
  storage?: RetryStorage | null;
}

/**
 * Reads each refresh of the page in use to its end before Next gets it, and asks once more when it breaks off.
 * When that fails too the page gets the broken answer as before, and its boundary shows the error at once: the
 * automatic load has been used. Returns the uninstall function.
 */
export function replayBrokenRefreshes(win: Window & typeof globalThis, { onBroken, storage = streamRetryStorage() }: ReplayOptions): () => void {
  const original = win.fetch;
  if (typeof original !== 'function') return () => undefined;
  const watched: typeof fetch = async (input, init) => {
    const res = await original.call(win, input, init);
    if (!res.ok || !res.body || !isRefresh(input, init, win.location)) return res;
    const first = await readBody(res.body);
    if (!('error' in first) || !isBrokenStreamError(first.error)) return answerWith(res, first);
    try {
      const again = await original.call(win, input, init);
      if (again.ok && again.body) {
        const second = await readBody(again.body);
        if (!('error' in second)) {
          onBroken(first.error, true);
          return answerWith(again, second);
        }
      }
    } catch {
      // No answer at all: the first one's error says what happened
    }
    takeStreamRetry(storage, win.location.pathname);
    onBroken(first.error, false);
    return answerWith(res, first);
  };
  win.fetch = watched;
  return () => {
    if (win.fetch === watched) win.fetch = original;
  };
}
