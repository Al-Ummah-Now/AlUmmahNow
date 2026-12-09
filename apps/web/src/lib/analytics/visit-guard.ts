/**
 * Cookieless edge guard for Site visits (#2434, owner decision D-SEO-9):
 *
 * 1. One visit per source per UTC day: computes a daily-rotating salted HMAC-SHA-256
 *    of (client IP, User-Agent). The daily salt is derived from INTERNAL_API_KEY + UTC day
 *    (or an ephemeral per-day random key when no secret is bound) and is never persisted.
 *    Raw IPs, raw User-Agents, and even the daily hashes never leave the edge Worker and
 *    are never written to analytics, queues, R2, or D1.
 *
 * 2. Pace check: a source that triggers more than VISIT_PACE_LIMIT_PER_MINUTE external/direct
 *    document loads within 60 seconds is flagged as automated for the rest of the UTC day.
 *    Automated loads are left out of visit counts and reported under the separate `automated`
 *    counter (first trip immediately, subsequent hits coalesced per isolate in batches of
 *    AUTOMATED_FLUSH_BATCH to bound queue/API/R2 cost during heavy crawls).
 *
 * Storage & cost:
 * - Zero D1 reads/writes, zero KV writes, zero Durable Objects.
 * - Uses a bounded in-isolate LRU Map (max MAX_ISOLATE_SOURCES, cleared at UTC midnight)
 *   backed by Cloudflare's per-colo Cache API (caches.default, free, TTL strictly < 24h
 *   and expiring at 00:00 UTC). Fails open to in-isolate state if Cache API is unavailable.
 */

export const VISIT_PACE_WINDOW_MS = 60_000;
/** External/direct top-level HTML loads per minute above which a source is treated as automated. */
export const VISIT_PACE_LIMIT_PER_MINUTE = 15;
/** Flush cadence for subsequent automated hits from an already-flagged source in one isolate. */
export const AUTOMATED_FLUSH_BATCH = 10;
/** Maximum distinct source hashes kept in one Worker isolate's memory for the current UTC day. */
const MAX_ISOLATE_SOURCES = 5_000;
const PACE_CACHE_TTL_SECONDS = 120;
const DAY_SALT_LABEL = 'aun site-visit-day-salt v1';
const encoder = new TextEncoder();

export interface VisitGuardRequest {
  url: string;
  headers: { get(name: string): string | null };
}

export interface VisitGuardCache {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
}

export interface VisitGuardOptions {
  now?: number;
  cache?: VisitGuardCache | null;
  getSecret?: () => Promise<string | null>;
}

export type VisitGuardVerdict =
  | { kind: 'visit'; count: 1 }
  | { kind: 'automated'; count: number }
  | { kind: 'skip'; count: 0 };

interface SourceState {
  /** Timestamps of candidate loads within the last VISIT_PACE_WINDOW_MS */
  timestamps: number[];
  /** Whether this source already had its single daily human visit counted */
  visitCounted: boolean;
  /** Whether this source tripped the pace check today */
  automated: boolean;
  /** Whether we already emitted the first automated report for this source */
  automatedReported: boolean;
  /** Coalesced automated loads waiting for the next batch flush */
  pendingAutomated: number;
}

interface DailyKeyEntry {
  day: string;
  secret: string | null;
  key: CryptoKey;
}

let cachedDailyKey: DailyKeyEntry | null = null;
let trackedDay = '';
const sources = new Map<string, SourceState>();
const inFlight = new Map<string, Promise<VisitGuardVerdict>>();

/** Clears isolate-local state (for unit tests). */
export function resetVisitGuardForTests(): void {
  cachedDailyKey = null;
  trackedDay = '';
  sources.clear();
  inFlight.clear();
}

/** Client IP from Cloudflare edge header, with proxy fallbacks for local/dev environments. */
export function clientAddressFromRequest(request: VisitGuardRequest): string | null {
  const raw =
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0] ||
    request.headers.get('x-real-ip') ||
    '';
  const trimmed = raw.trim().toLowerCase().slice(0, 128);
  return trimmed || null;
}

/** Seconds remaining until the next 00:00 UTC, clamped strictly under 24 hours (1..86399). */
export function secondsUntilUtcMidnight(now: number): number {
  const d = new Date(now);
  const nextMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.min(86_399, Math.ceil((nextMidnight - now) / 1000)));
}

function utcDayOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function resolveWorkerSecret(): Promise<string | null> {
  try {
    const { getCloudflareContext } = await import('@opennextjs/cloudflare');
    const cf = (await getCloudflareContext({ async: true })) as {
      env?: { INTERNAL_API_KEY?: string | { get(): Promise<string> } };
    };
    const binding = cf?.env?.INTERNAL_API_KEY;
    if (!binding) return null;
    const value = typeof binding === 'string' ? binding : await binding.get().catch(() => '');
    return value || null;
  } catch {
    return null;
  }
}

async function dailyKeyFor(day: string, secret: string | null): Promise<CryptoKey> {
  if (cachedDailyKey && cachedDailyKey.day === day && cachedDailyKey.secret === secret) {
    return cachedDailyKey.key;
  }
  let rawDayKey: BufferSource;
  if (secret) {
    const root = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    rawDayKey = await crypto.subtle.sign('HMAC', root, encoder.encode(`${DAY_SALT_LABEL}\n${day}`));
  } else {
    // Ephemeral per-day random key kept only in isolate memory when no secret is bound
    rawDayKey = crypto.getRandomValues(new Uint8Array(32));
  }
  const key = await crypto.subtle.importKey('raw', rawDayKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  cachedDailyKey = { day, secret, key };
  return key;
}

/**
 * Daily-rotating salted hash of (IP, User-Agent). Rotates automatically at 00:00 UTC.
 * Returns a 32-char lowercase hex string (128 bits); never reversible without the daily salt.
 */
export async function dailySourceHash(ip: string, userAgent: string, day: string, secret: string | null): Promise<string> {
  const key = await dailyKeyFor(day, secret);
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(`${ip}\n${userAgent.slice(0, 512)}`));
  return toHex(digest).slice(0, 32);
}

function defaultEdgeCache(): VisitGuardCache | undefined {
  return (globalThis as unknown as { caches?: { default?: VisitGuardCache } }).caches?.default;
}

async function readCacheJson<T>(cache: VisitGuardCache | undefined, url: string): Promise<T | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(url);
    return hit ? ((await hit.json()) as T) : null;
  } catch {
    return null;
  }
}

async function writeCacheJson(cache: VisitGuardCache | undefined, url: string, value: unknown, ttlSeconds: number): Promise<void> {
  if (!cache) return;
  try {
    await cache.put(
      url,
      new Response(JSON.stringify(value), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttlSeconds}` },
      }),
    );
  } catch {
    // Fail open: isolate state still enforces dedup and pace
  }
}

function rememberSource(hash: string, state: SourceState): void {
  if (sources.has(hash)) {
    sources.delete(hash);
  } else if (sources.size >= MAX_ISOLATE_SOURCES) {
    const oldest = sources.keys().next().value;
    if (oldest !== undefined) sources.delete(oldest);
  }
  sources.set(hash, state);
}

/**
 * Decides whether a candidate visit should be counted as a human visit (at most once per
 * source per UTC day), excluded as automated traffic (exceeded VISIT_PACE_LIMIT_PER_MINUTE),
 * or silently skipped (repeat within the same day or coalesced automated hit).
 */
export async function evaluateVisitGuard(request: VisitGuardRequest, options: VisitGuardOptions = {}): Promise<VisitGuardVerdict> {
  const ip = clientAddressFromRequest(request);
  // No client IP header (e.g. bare local/unit test without proxy headers): count normally
  if (!ip) return { kind: 'visit', count: 1 };

  const now = options.now ?? Date.now();
  const day = utcDayOf(now);
  const origin = new URL(request.url).origin;
  const cache = options.cache === undefined ? defaultEdgeCache() : (options.cache ?? undefined);
  const secret = await (options.getSecret ?? resolveWorkerSecret)();
  const hash = await dailySourceHash(ip, request.headers.get('user-agent') ?? '', day, secret);
  const flightKey = `${day}:${hash}`;

  // Serialize concurrent requests for the same source hash in this isolate so simultaneous
  // page loads cannot race past the daily cache lookup and double-count the first visit.
  const prev = inFlight.get(flightKey);
  const run = (prev ? prev.catch(() => undefined) : Promise.resolve()).then(() =>
    evaluateHash(origin, day, hash, now, cache),
  );
  inFlight.set(flightKey, run);
  run.finally(() => {
    if (inFlight.get(flightKey) === run) inFlight.delete(flightKey);
  });
  return run;
}

async function evaluateHash(
  origin: string,
  day: string,
  hash: string,
  now: number,
  cache: VisitGuardCache | undefined,
): Promise<VisitGuardVerdict> {
  if (trackedDay !== day) {
    trackedDay = day;
    sources.clear();
  }

  const dailyUrl = `${origin}/__edge-cache/site-visit/v1/day/${day}/${hash}`;
  let state = sources.get(hash);
  if (!state) {
    const cachedDaily = await readCacheJson<{ v?: number; automated?: boolean }>(cache, dailyUrl);
    if (cachedDaily?.v === 1) {
      const automated = Boolean(cachedDaily.automated);
      state = {
        timestamps: [],
        visitCounted: true,
        automated,
        automatedReported: automated,
        pendingAutomated: 0,
      };
    } else {
      state = {
        timestamps: [],
        visitCounted: false,
        automated: false,
        automatedReported: false,
        pendingAutomated: 0,
      };
    }
  }
  rememberSource(hash, state);

  // Rolling 60-second pace window in isolate memory
  const cutoff = now - VISIT_PACE_WINDOW_MS;
  while (state.timestamps.length > 0 && state.timestamps[0]! < cutoff) {
    state.timestamps.shift();
  }
  state.timestamps.push(now);
  if (state.timestamps.length > VISIT_PACE_LIMIT_PER_MINUTE + 1) {
    state.timestamps.shift();
  }

  // Cross-isolate pace check via per-colo Cache API (stops once already flagged automated)
  if (!state.automated) {
    const minuteBucket = Math.floor(now / VISIT_PACE_WINDOW_MS);
    const paceUrl = `${origin}/__edge-cache/site-visit/v1/pace/${day}/${minuteBucket}/${hash}`;
    const cachedPace = await readCacheJson<{ c?: number }>(cache, paceUrl);
    const remoteCount = typeof cachedPace?.c === 'number' && Number.isFinite(cachedPace.c) ? cachedPace.c : 0;
    const effectiveCount = Math.max(state.timestamps.length, remoteCount + 1);
    await writeCacheJson(cache, paceUrl, { c: effectiveCount }, PACE_CACHE_TTL_SECONDS);

    if (effectiveCount > VISIT_PACE_LIMIT_PER_MINUTE) {
      state.automated = true;
      await writeCacheJson(cache, dailyUrl, { v: 1, automated: true }, secondsUntilUtcMidnight(now));
    }
  }

  if (state.automated) {
    if (!state.automatedReported) {
      state.automatedReported = true;
      return { kind: 'automated', count: 1 };
    }
    state.pendingAutomated += 1;
    if (state.pendingAutomated >= AUTOMATED_FLUSH_BATCH) {
      const count = state.pendingAutomated;
      state.pendingAutomated = 0;
      return { kind: 'automated', count };
    }
    return { kind: 'skip', count: 0 };
  }

  if (state.visitCounted) {
    return { kind: 'skip', count: 0 };
  }

  state.visitCounted = true;
  await writeCacheJson(cache, dailyUrl, { v: 1, automated: false }, secondsUntilUtcMidnight(now));
  return { kind: 'visit', count: 1 };
}
