/**
 * Playback failure captures (owner 2026-12-20: "always record the request and response"; "we need
 * to know which is which"). When a player gives up on a source, it records the failed manifest
 * request and the CDN's answer; api-videos stores it per video with who sent it (a real viewer or a
 * bot), and the admin Errors item shows it. Only real viewers' failures raise a needs-action item.
 *
 * Privacy: never an IP, a cookie, an Authorization header or a signature value. A signed URL keeps
 * its scheme, host and path; the signature becomes "[signed, expires <time>, valid at request: yes|no]".
 * Request headers are an allow list; response headers drop the cookie and client-address ones.
 */
import { surfaceOf, parseClientHeader } from './request-origin';

/** Who reported a failure. Signed-in callers are always viewers. */
export const PLAYBACK_CLIENT_CLASSES = ['viewer', 'bot', 'unknown'] as const;
export type PlaybackClientClass = (typeof PLAYBACK_CLIENT_CLASSES)[number];

export interface PlaybackFailureRequest {
  method: string;
  /** scheme://host/path with the signature replaced (redactSignedUrl) */
  url: string;
  /** The origin of the Referer the browser sent (never its path), when known */
  refererOrigin?: string;
  origin?: string;
  userAgent?: string;
  range?: string;
}

export interface PlaybackFailureResponse {
  /** HTTP status; null when the browser hid it (a CORS-blocked or network failure) */
  status: number | null;
  statusText?: string;
  /** Response headers the client could read (CORS exposes only some) */
  headers: Record<string, string>;
  /** The first 2 KB of the body as text */
  body?: string;
  /** ms from the request to the answer */
  timingMs?: number;
  /** The browser gave no status at all: blocked by CORS, offline, or aborted (never a guessed status) */
  opaque?: boolean;
}

export interface PlaybackFailureCapture {
  /** ISO time the request was made */
  at: string;
  provider: string;
  reason: string;
  request: PlaybackFailureRequest;
  response: PlaybackFailureResponse;
}

/** The same capture with who sent it, as stored and shown */
export interface PlaybackFailureRecord extends PlaybackFailureCapture {
  id: string;
  videoId: string;
  client: PlaybackClientClass;
  /** surface word (web, ios, bot, …) */
  surface: string;
  app?: string;
  appVersion?: string;
  /** When api-videos received the report */
  receivedAt: string;
}

/** Failures of one video split by who saw them, and by status */
export interface PlaybackFailureSplit {
  viewer: { total: number; byStatus: Record<string, number> };
  bot: { total: number; byStatus: Record<string, number> };
  unknown: { total: number; byStatus: Record<string, number> };
}

export const PLAYBACK_FAILURE_BODY_MAX = 2048;
const HEADER_VALUE_MAX = 300;
const HEADERS_MAX = 40;
const URL_MAX = 500;
const UA_MAX = 300;

/** Response headers never stored: cookies and anything that names the client's address */
const DROPPED_RESPONSE_HEADERS = new Set(['set-cookie', 'set-cookie2', 'cookie', 'authorization', 'proxy-authorization', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip', 'forwarded', 'x-client-ip']);
/** Query parameters that carry a signature or its expiry */
const SIGNED_PARAMS = new Set(['token', 'expires', 'exp', 'token_path', 'token_countries', 'token_countries_blocked', 'sig', 'signature', 'x-amz-signature', 'x-amz-credential', 'x-amz-security-token', 'x-amz-date', 'x-amz-expires', 'policy', 'key-pair-id', 'hdnts', 'hmac', 'verify']);
const EXPIRY_PARAMS = ['expires', 'exp', 'x-amz-expires'];

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function signedMarker(expires: number | null, nowMs: number): string {
  if (expires === null) return '[signed]';
  const ms = expires > 1e12 ? expires : expires * 1000;
  const valid = ms > nowMs ? 'yes' : 'no';
  let at = String(expires);
  try {
    at = new Date(ms).toISOString();
  } catch {
    /* keep the number */
  }
  return `[signed, expires ${at}, valid at request: ${valid}]`;
}

/**
 * A signed media URL without its signature: Bunny's path token (/bcdn_token=…&expires=…&token_path=…/)
 * and query tokens (?token=…&expires=…, R2 /priv/ tokens, S3/CloudFront style) become one marker that
 * says when it expires and whether it was still valid when the request was made. Anything that is
 * not a URL is dropped. Pure.
 */
export function redactSignedUrl(raw: unknown, nowMs: number = Date.now()): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return '[not a URL]';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return '[not a URL]';
  url.username = '';
  url.password = '';
  let marker: string | null = null;
  // Bunny path form: /bcdn_token=<t>&expires=<ts>&token_path=<p>/rest
  const path = url.pathname;
  const pathToken = /^\/(bcdn_token=[^/]*)(\/.*)?$/.exec(path);
  let cleanPath = path;
  if (pathToken) {
    const exp = /(?:^|&)expires=(\d+)/.exec(pathToken[1]!);
    marker = signedMarker(exp ? Number(exp[1]) : null, nowMs);
    cleanPath = pathToken[2] ?? '/';
  }
  const kept: string[] = [];
  let expiry: number | null = null;
  let signedQuery = false;
  for (const [name, value] of url.searchParams) {
    const lower = name.toLowerCase();
    if (SIGNED_PARAMS.has(lower)) {
      signedQuery = true;
      if (EXPIRY_PARAMS.includes(lower) && /^\d+$/.test(value)) expiry = Number(value);
      continue;
    }
    kept.push(`${encodeURIComponent(name)}=${encodeURIComponent(clip(value, 80))}`);
  }
  if (signedQuery && !marker) marker = signedMarker(expiry, nowMs);
  const out = `${url.protocol}//${url.host}${marker && pathToken ? `/${marker}` : ''}${cleanPath}${kept.length ? `?${kept.join('&')}` : ''}${marker && !pathToken ? ` ${marker}` : ''}`;
  return clip(out, URL_MAX);
}

/** Response headers worth keeping: lower-case names, capped values, cookies and client addresses dropped. Pure. */
export function sanitizeResponseHeaders(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (name: string, value: unknown) => {
    const key = name.trim().toLowerCase();
    if (!key || !/^[a-z0-9-]{1,64}$/.test(key) || DROPPED_RESPONSE_HEADERS.has(key) || Object.keys(out).length >= HEADERS_MAX) return;
    out[key] = clip(String(value ?? '').replace(/[\r\n]+/g, ' '), HEADER_VALUE_MAX);
  };
  if (typeof input === 'string') {
    // XMLHttpRequest.getAllResponseHeaders(): "name: value\r\n…"
    for (const line of input.split(/\r?\n/)) {
      const at = line.indexOf(':');
      if (at > 0) add(line.slice(0, at), line.slice(at + 1).trim());
    }
  } else if (input && typeof input === 'object') {
    const entries = typeof (input as Headers).forEach === 'function' && typeof (input as Headers).get === 'function'
      ? (() => { const list: [string, string][] = []; (input as Headers).forEach((v, k) => list.push([k, v])); return list; })()
      : Object.entries(input as Record<string, unknown>);
    for (const [k, v] of entries) add(k, v);
  }
  return out;
}

/** The origin of a Referer (never its path or query); undefined when it is not a URL. Pure. */
export function refererOriginOf(referer: unknown): string | undefined {
  if (typeof referer !== 'string' || !referer) return undefined;
  try {
    const u = new URL(referer);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

const PROVIDER = /^[a-z0-9]{1,16}$/;
const REASON = /^[a-z0-9_]{1,32}$/;

/**
 * An untrusted capture (from a player, through the web's server action or a native app) made safe to
 * store: URLs redacted again, headers sanitized, body cut to 2 KB, every string capped. Null when it
 * is not a capture. Pure.
 */
export function scrubPlaybackCapture(raw: unknown, nowMs: number = Date.now()): PlaybackFailureCapture | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, any>;
  const req = c.request && typeof c.request === 'object' ? c.request : {};
  const res = c.response && typeof c.response === 'object' ? c.response : {};
  const provider = typeof c.provider === 'string' && PROVIDER.test(c.provider) ? c.provider : null;
  const reason = typeof c.reason === 'string' && REASON.test(c.reason) ? c.reason : 'other';
  if (!provider) return null;
  const atMs = typeof c.at === 'string' ? Date.parse(c.at) : NaN;
  const at = Number.isFinite(atMs) && Math.abs(atMs - nowMs) < 24 * 3600_000 ? new Date(atMs).toISOString() : new Date(nowMs).toISOString();
  const status = Number.isInteger(res.status) && res.status >= 100 && res.status <= 599 ? (res.status as number) : null;
  const str = (v: unknown, max: number) => (typeof v === 'string' && v ? clip(v.replace(/[\r\n]+/g, ' '), max) : undefined);
  const request: PlaybackFailureRequest = {
    method: typeof req.method === 'string' && /^[A-Z]{3,7}$/.test(req.method) ? req.method : 'GET',
    // Redacted again against the request's own time: "valid at request" is about when it was sent
    url: redactSignedUrl(typeof req.url === 'string' ? req.url : '', Number.isFinite(atMs) ? atMs : nowMs) || '[none]',
    ...(refererOriginOf(req.refererOrigin) ? { refererOrigin: refererOriginOf(req.refererOrigin) } : {}),
    ...(refererOriginOf(req.origin) ? { origin: refererOriginOf(req.origin) } : {}),
    ...(str(req.userAgent, UA_MAX) ? { userAgent: str(req.userAgent, UA_MAX) } : {}),
    ...(typeof req.range === 'string' && /^bytes=\d*-\d*$/.test(req.range) ? { range: req.range } : {}),
  };
  const body = typeof res.body === 'string' ? res.body.slice(0, PLAYBACK_FAILURE_BODY_MAX) : undefined;
  const response: PlaybackFailureResponse = {
    status,
    ...(str(res.statusText, 80) ? { statusText: str(res.statusText, 80) } : {}),
    headers: sanitizeResponseHeaders(res.headers),
    ...(body ? { body } : {}),
    ...(Number.isFinite(res.timingMs) && res.timingMs >= 0 ? { timingMs: Math.min(Math.round(res.timingMs), 600_000) } : {}),
    ...(status === null ? { opaque: true } : {}),
  };
  return { at, provider, reason, request, response };
}

/**
 * Who reported: signed in → viewer; Cloudflare's verified bot, or a crawler / headless / script user
 * agent (the error reporter's surface classifier, request-origin.ts) → bot; a browser or one of our
 * apps → viewer; anything else → unknown. Pure.
 */
export function playbackClientOf(input: { userAgent?: string | null; clientHeader?: string | null; signedIn?: boolean; verifiedBot?: boolean }): { client: PlaybackClientClass; surface: string; app?: string; appVersion?: string } {
  const parsed = parseClientHeader(input.clientHeader ?? null);
  const surface = surfaceOf({ client: parsed, userAgent: input.userAgent ?? null, app: 'web' });
  const app = parsed ? { app: parsed.app, ...(parsed.version ? { appVersion: parsed.version } : {}) } : {};
  if (input.signedIn) return { client: 'viewer', surface, ...app };
  if (input.verifiedBot || surface === 'bot') return { client: 'bot', surface: 'bot', ...app };
  if (surface === 'unknown' || surface === 'api') return { client: 'unknown', surface, ...app };
  return { client: 'viewer', surface, ...app };
}

/** The split of a video's failures by client class and status. Pure. */
export function splitPlaybackFailures(rows: ReadonlyArray<{ client: string; status: number | null; n?: number }>): PlaybackFailureSplit {
  const split: PlaybackFailureSplit = { viewer: { total: 0, byStatus: {} }, bot: { total: 0, byStatus: {} }, unknown: { total: 0, byStatus: {} } };
  for (const r of rows) {
    const cls: PlaybackClientClass = r.client === 'viewer' || r.client === 'bot' ? r.client : 'unknown';
    const n = r.n ?? 1;
    const key = r.status === null || r.status === undefined ? 'none' : String(r.status);
    split[cls].total += n;
    split[cls].byStatus[key] = (split[cls].byStatus[key] ?? 0) + n;
  }
  return split;
}
