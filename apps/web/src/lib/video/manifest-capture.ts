// tenant-safe file: its state is used in the browser only, where a page is one brand's
/**
 * The failed manifest request and the CDN's answer, as the player saw them (owner 2026-12-20:
 * "always record the request and response"). VHS's onResponse hook sees every playlist request; the
 * last failed one is kept per player and sent with the fallback report (useDeliveryPlayback →
 * fetchFallbackPlayback → POST /api/videos/:id/playback), where api-videos scrubs and stores it.
 *
 * What a browser can read: the status (0 when CORS or the network hid it: then the capture says
 * "opaque", never a guessed status), the response headers the CDN exposes to CORS
 * (getAllResponseHeaders), the body text. The Referer is not readable: the page sends its origin
 * under our strict-origin-when-cross-origin policy (lib/security/csp.ts), so that origin is recorded.
 * The signed URL, the headers and the body are scrubbed here already; the API does it again.
 */
import { redactSignedUrl, sanitizeResponseHeaders, scrubAnswerBody } from '@al-ummah/shared-types';

export interface PlaybackFailureCaptureInput {
  at: string;
  request: { method: string; url: string; refererOrigin?: string; origin?: string; userAgent?: string; range?: string };
  response: { status: number | null; statusText?: string; headers: Record<string, string>; body?: string; timingMs?: number; opaque?: boolean };
}

/** The parts of a VHS xhr request object read here */
export interface VhsRequestLike {
  uri?: string;
  requestType?: string;
  requestTime?: number;
  status?: number;
  statusText?: string;
  responseText?: unknown;
  responseType?: string;
  headers?: Record<string, string>;
  getAllResponseHeaders?: () => string;
}

/** A manifest (playlist) request: VHS's own type, else the URL. Pure. */
export function isManifestRequest(request: VhsRequestLike): boolean {
  if (request.requestType === 'hls-playlist' || request.requestType === 'dash-manifest') return true;
  return typeof request.uri === 'string' && /\.m3u8(?:[?#]|$)/i.test(request.uri);
}

/** A capture of one failed request: 4xx/5xx, or no status at all. Null for a success. Pure but for the clock and navigator. */
export function captureOf(request: VhsRequestLike, now: number = Date.now(), env: { origin?: string; userAgent?: string } = browserEnv()): PlaybackFailureCaptureInput | null {
  const status = typeof request.status === 'number' ? request.status : 0;
  if (status >= 200 && status < 400) return null;
  const started = typeof request.requestTime === 'number' ? request.requestTime : now;
  let headers: Record<string, string> = {};
  try {
    headers = sanitizeResponseHeaders(request.getAllResponseHeaders?.() ?? '');
  } catch {
    headers = {};
  }
  let body: string | undefined;
  try {
    const text = request.responseType === '' || request.responseType === 'text' || request.responseType === undefined ? request.responseText : undefined;
    body = typeof text === 'string' && text ? scrubAnswerBody(text) : undefined;
  } catch {
    body = undefined;
  }
  const range = request.headers?.Range ?? request.headers?.range;
  return {
    at: new Date(started).toISOString(),
    request: {
      method: 'GET',
      url: redactSignedUrl(request.uri ?? '', started) || '[none]',
      ...(env.origin ? { refererOrigin: env.origin, origin: env.origin } : {}),
      ...(env.userAgent ? { userAgent: env.userAgent.slice(0, 300) } : {}),
      ...(typeof range === 'string' && /^bytes=\d*-\d*$/.test(range) ? { range } : {}),
    },
    response: {
      status: status >= 100 ? status : null,
      ...(request.statusText ? { statusText: String(request.statusText).slice(0, 80) } : {}),
      headers,
      ...(body ? { body } : {}),
      timingMs: Math.max(0, now - started),
      ...(status < 100 ? { opaque: true } : {}),
    },
  };
}

function browserEnv(): { origin?: string; userAgent?: string } {
  if (typeof window === 'undefined') return {};
  return { origin: window.location?.origin, userAgent: typeof navigator === 'undefined' ? undefined : navigator.userAgent };
}

type ResponseHook = (request: VhsRequestLike, error?: unknown, response?: unknown) => void;
type VhsLike = { xhr?: { onResponse?: (cb: ResponseHook) => void } };

/** Recent failed manifest requests, raw URL (in memory only, never sent) → capture */
const recent: { uri: string; capture: PlaybackFailureCaptureInput }[] = [];
const RECENT_MAX = 20;
let installed = false;

/** Records a failed manifest request (the VHS response hook). Exported for tests. */
export function noteManifestResponse(request: VhsRequestLike, now: number = Date.now()): void {
  try {
    if (!request || typeof request.uri !== 'string' || !isManifestRequest(request)) return;
    const capture = captureOf(request, now);
    if (!capture) return;
    recent.push({ uri: request.uri, capture });
    if (recent.length > RECENT_MAX) recent.shift();
  } catch {
    /* never break playback for a report */
  }
}

/**
 * Watch every player's manifest requests through VHS's global response hook (players without their
 * own hooks use it). Once per page; a no-op without VHS (native HLS in Safari: the browser makes the
 * request and nothing is readable, so the report carries the error class only).
 */
export function installManifestWatch(videojs: { Vhs?: VhsLike } | null | undefined): void {
  if (installed) return;
  const onResponse = videojs?.Vhs?.xhr?.onResponse;
  if (typeof onResponse !== 'function') return;
  installed = true;
  onResponse.call(videojs!.Vhs!.xhr, (request) => noteManifestResponse(request));
}

/**
 * The latest failed manifest request of a source: its own URL, or a playlist under the same
 * directory (a rendition playlist of the same video). Null when none was seen.
 */
export function lastManifestFailure(src: string): PlaybackFailureCaptureInput | null {
  const dir = src.slice(0, src.lastIndexOf('/') + 1);
  for (let i = recent.length - 1; i >= 0; i--) {
    const r = recent[i]!;
    if (r.uri === src || (dir && r.uri.startsWith(dir))) return r.capture;
  }
  return null;
}

/** Tests */
export function resetManifestWatch(): void {
  recent.length = 0;
  installed = false;
}
