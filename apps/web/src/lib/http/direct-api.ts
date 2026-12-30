/**
 * The server's reads of the videos API go straight to its Worker (service binding API_VIDEOS), not out to its public
 * address and back in (docs/operations/page-speed.md). Only where the binding is set: local development, tests and
 * every environment without it fetch the public address as before.
 *
 * Only the reads named in DIRECT (GET and HEAD) go directly; everything else keeps the public address. The API is asked
 * under its public URL, so brand, routes and edge-cache keys are the same. The visitor's address and country come from
 * Cloudflare: from the request it gave this Worker, never from a header on the call. A call that breaks is asked once
 * more on the public address.
 *
 * Next's own fetch (its cache, and one answer for equal reads of a page) stays around this one, which must therefore be
 * there first. Where it isn't, every read keeps the public address.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { logger } from '../logger-server';

interface Fetcher {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}
interface Direct {
  api: Fetcher;
  host: string;
  visitor: Record<string, string>;
  cf: unknown;
}

/** What a Worker's own calls carry on the public address */
const WORKER_ADDRESS = '2a06:98c0:3600::103';
/** Everything that says where a request comes from: replaced, whoever set it */
const ORIGIN_HEADERS = ['cf-connecting-ip', 'cf-connecting-ipv6', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'cf-worker', 'true-client-ip', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip'];
/** What Home, Explore and a video's page read */
const DIRECT = [/^\/api\/discovery\/(home|featured)$/, /^\/api\/(categories|live-streams|videos)$/, /^\/api\/(videos|channels|sites\/by-channel)\/[^/]+$/];
const REDIRECTS = [301, 302, 303, 307, 308];

const current = new AsyncLocalStorage<Direct>();
// tenant-safe: whether the code below is installed, or can't be
let installed: 'no' | 'yes' | 'too late' = 'no';
/** Set by Next once its fetch is in place (next/dist/server/lib/patch-fetch-symbol) */
const NEXT_IS_IN_PLACE = Symbol.for('next-patch');

function hostOf(url: string | undefined): string | null {
  try {
    const parsed = new URL(url ?? '');
    return parsed.protocol === 'https:' ? parsed.host : null;
  } catch {
    return null;
  }
}

/** Runs a request so that its reads of the API at `env.API_URL` use the binding, when there is one. */
export function runWithDirectApi<T>(request: Request, env: unknown, run: () => T): T {
  const { API_VIDEOS: api, API_URL } = (env ?? {}) as { API_VIDEOS?: Fetcher; API_URL?: string };
  const host = hostOf(API_URL);
  if (typeof api?.fetch !== 'function' || !host) return run();
  if (!install()) return run();
  const visitor: Record<string, string> = { 'CF-Connecting-IP': request.headers.get('cf-connecting-ip') || WORKER_ADDRESS };
  for (const name of ['CF-IPCountry', 'CF-Ray']) {
    const value = request.headers.get(name);
    if (value) visitor[name] = value;
  }
  return current.run({ api, host, visitor, cf: (request as { cf?: unknown }).cf }, run);
}

/** Whether a read may go directly. A search never does. */
export function isDirectRead(url: string): boolean {
  const { pathname, searchParams } = new URL(url);
  return pathname !== '/api/videos/search' && !searchParams.has('q') && DIRECT.some((path) => path.test(pathname));
}

type Fetch = typeof globalThis.fetch;

async function direct(to: Direct, publicly: () => Promise<Response>, url: string, given: Request | undefined, init: RequestInit | undefined, method: string): Promise<Response> {
  const headers = new Headers(init?.headers ?? given?.headers);
  for (const name of ORIGIN_HEADERS) headers.delete(name);
  for (const [name, value] of Object.entries(to.visitor)) headers.set(name, value);
  const signal = init?.signal ?? given?.signal;
  let response: Response;
  try {
    // A redirect is not followed here: the binding would ask the API for it, also when it leads to another host
    response = await to.api.fetch(url, { method, headers, redirect: 'manual', ...(signal ? { signal } : {}), ...(to.cf ? { cf: to.cf } : {}) } as RequestInit);
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.warn('[DirectApi] Asked on the public address instead', { path: new URL(url).pathname, error: error instanceof Error ? error.message : String(error) });
    return publicly();
  }
  if (REDIRECTS.includes(response.status) && (init?.redirect ?? given?.redirect ?? 'follow') !== 'manual') {
    await response.body?.cancel();
    return publicly();
  }
  return response;
}

/** False where Next's fetch is there already: this one would end up around it. */
function install(): boolean {
  if (installed !== 'no') return installed === 'yes';
  if ((globalThis as { [NEXT_IS_IN_PLACE]?: boolean })[NEXT_IS_IN_PLACE]) {
    installed = 'too late';
    logger.warn("[DirectApi] Off: Next's fetch was there first");
    return false;
  }
  installed = 'yes';
  const original: Fetch = globalThis.fetch;
  globalThis.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const publicly = () => original.call(this as never, input as never, init);
    const to = current.getStore();
    if (!to) return publicly();
    const given = typeof input === 'object' && 'headers' in input ? input : undefined;
    const url = given ? given.url : String(input);
    const method = (init?.method ?? given?.method ?? 'GET').toUpperCase();
    if ((method !== 'GET' && method !== 'HEAD') || hostOf(url) !== to.host || !isDirectRead(url)) return publicly();
    return direct(to, publicly, url, given, init, method);
  } as Fetch;
  return true;
}

/** Exposed for tests. */
export function resetDirectApi(): void {
  installed = 'no';
}
