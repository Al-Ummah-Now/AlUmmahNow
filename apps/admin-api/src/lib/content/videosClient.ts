/**
 * Calls api-videos' /internal/admin/* (the content data owner) over the VIDEOS
 * service binding, authenticated with the shared INTERNAL_API_KEY. The acting
 * admin's id travels in X-Admin-Actor. Local dev without the binding can point
 * VIDEOS_API_URL at a running api-videos instead.
 */

export interface VideosClientEnv {
  VIDEOS?: { fetch(input: Request | string, init?: RequestInit): Promise<Response> };
  VIDEOS_API_URL?: string;
  INTERNAL_API_KEY?: string | { get(): Promise<string> };
}

/** An api-videos answer that was not a success, passed on to the admin as is. */
export class VideosError extends Error {
  /** api-videos' Retry-After on a 503 (seconds), passed on to the admin */
  retryAfter?: string;
  failureHop?: ReturnType<typeof importFailureHop>;
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

export function importFailureHop(headers: Headers): 'r2' | 'timeout' | 'api-videos' {
  const hop = headers.get('X-Import-Failure-Hop');
  return hop === 'r2' || hop === 'timeout' ? hop : 'api-videos';
}

export interface VideosCall {
  method?: string;
  query?: Record<string, string | number | boolean | string[] | undefined | null>;
  json?: unknown;
  form?: FormData;
  /** A raw body passed through as it is (Admin Tools rendition files), with its type and length */
  raw?: { body: ReadableStream | ArrayBuffer | null; contentType?: string; contentLength?: string | null };
  actorId?: string;
  idempotencyKey?: string;
  appLocale?: string;
  duplicateCanRemove?: boolean;
  /** Path prefix on api-videos (default /internal/admin; CSAM /internal/csam; Payments /internal/billing; Discovery /internal/discovery; Help sync /internal/help; Kids check /internal/kids-check) */
  base?: '/internal/admin' | '/internal/csam' | '/internal/billing' | '/internal/support' | '/internal/discovery' | '/internal/help' | '/internal/kids-check';
}

async function internalKey(env: VideosClientEnv): Promise<string> {
  const binding = env.INTERNAL_API_KEY;
  const key = typeof binding === 'string' ? binding : await binding?.get();
  if (!key) throw new VideosError(500, 'not_configured', 'INTERNAL_API_KEY is not configured');
  return key;
}

export function queryString(query: VideosCall['query']): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    params.set(name, Array.isArray(value) ? value.join(',') : String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

/** The raw response of an api-videos internal route (streams: CSAM evidence downloads). */
export async function fetchVideosRaw(env: VideosClientEnv, path: string, call: Pick<VideosCall, 'actorId' | 'base'> = {}): Promise<Response> {
  const headers: Record<string, string> = { 'X-API-Key': await internalKey(env) };
  if (call.actorId) headers['X-Admin-Actor'] = call.actorId;
  const suffix = `${call.base ?? '/internal/admin'}${path}`;
  if (env.VIDEOS) return env.VIDEOS.fetch(`https://videos.internal${suffix}`, { headers });
  if (env.VIDEOS_API_URL) return fetch(`${env.VIDEOS_API_URL.replace(/\/$/, '')}${suffix}`, { headers });
  throw new VideosError(500, 'not_configured', 'The VIDEOS service binding is not configured');
}

export async function callVideos<T>(env: VideosClientEnv, path: string, call: VideosCall = {}): Promise<T> {
  const headers: Record<string, string> = { 'X-API-Key': await internalKey(env) };
  if (call.actorId) headers['X-Admin-Actor'] = call.actorId;
  if (call.idempotencyKey) headers['Idempotency-Key'] = call.idempotencyKey;
  if (call.appLocale) headers['X-App-Locale'] = call.appLocale;
  if (call.duplicateCanRemove !== undefined) headers['X-Duplicates-Can-Remove'] = String(call.duplicateCanRemove);
  let body: BodyInit | undefined;
  if (call.form) body = call.form;
  else if (call.raw) {
    body = call.raw.body ?? undefined;
    headers['Content-Type'] = call.raw.contentType ?? 'application/octet-stream';
    if (call.raw.contentLength) headers['Content-Length'] = call.raw.contentLength;
  } else if (call.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(call.json);
  }
  const init: RequestInit = { method: call.method ?? 'GET', headers, body };
  // A streamed body (Node's fetch in local dev wants it said; Workers ignore it)
  if (body instanceof ReadableStream) (init as RequestInit & { duplex?: string }).duplex = 'half';
  const suffix = `${call.base ?? '/internal/admin'}${path}${queryString(call.query)}`;

  let response: Response;
  if (env.VIDEOS) response = await env.VIDEOS.fetch(`https://videos.internal${suffix}`, init);
  else if (env.VIDEOS_API_URL) response = await fetch(`${env.VIDEOS_API_URL.replace(/\/$/, '')}${suffix}`, init);
  else throw new VideosError(500, 'not_configured', 'The VIDEOS service binding is not configured');

  // No content (a stored rendition file): nothing to read
  if (response.status === 204) return undefined as T;
  const payload = (await response.json().catch(() => null)) as ({ success?: boolean; result?: T; code?: string; error?: string } & Record<string, unknown>) | null;
  if (!response.ok || !payload?.success) {
    // Counts and the like next to the code (a tier with users: { users }) reach the admin as they are.
    // api-videos' own envelope fields (message, lang, action) are left behind: it answered in English
    // (no X-App-Locale on a service call), and admin-api's envelope writes them in the caller's language
    const { success: _s, result: _r, code: _c, error: _e, message: _m, lang: _l, action: _a, ...details } = payload ?? {};
    const error = new VideosError(
      response.ok ? 502 : response.status,
      payload?.code ?? 'videos_error',
      payload?.error ?? `api-videos answered ${response.status}`,
      Object.keys(details).length ? details : undefined,
    );
    if (response.status === 503) error.failureHop = importFailureHop(response.headers);
    const retryAfter = response.headers.get('Retry-After');
    if (retryAfter && /^\d{1,4}$/.test(retryAfter)) error.retryAfter = retryAfter;
    throw error;
  }
  return payload.result as T;
}
