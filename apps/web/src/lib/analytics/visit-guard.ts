/**
 * Cookieless edge guard for Site visits (#2434, owner decision D-SEO-9):
 *
 * 1. One visit per source per UTC day: computes a daily-rotating salted HMAC-SHA-256
 *    of (client IP, User-Agent). The daily key is domain-separated via two-step HMAC from
 *    INTERNAL_API_KEY + UTC day (matching skew-hop.ts so hashes cannot leak INTERNAL_API_KEY
 *    or forge X-API-Key/skew signatures; a dedicated secret binding is a possible future option
 *    to narrow blast radius, acceptable here because hashes stay in <24h per-colo Cache API
 *    and never reach logs, queues, R2, or D1). When no secret is bound (e.g. staging/local dev),
 *    an ephemeral per-day 32-byte random key is generated in isolate memory and never persisted.
 *
 * 2. Pace check: a source that triggers more than VISIT_PACE_LIMIT_PER_MINUTE external/direct
 *    document loads within 60 seconds is flagged as automated for the rest of the UTC day.
 *    At most the first load before detection counts as 1 visit; once flagged, subsequent loads
 *    for the rest of the UTC day are excluded from visits and breakdowns and counted under the
 *    separate `automated` counter (first trip immediately, subsequent hits coalesced per isolate
 *    in batches of AUTOMATED_FLUSH_BATCH; up to 9 trailing hits per isolate may remain unflushed
 *    if a crawl stops or the isolate recycles).
 *
 * Storage & cost:
 * - Zero D1 reads/writes, zero KV writes, zero Durable Objects.
 * - Bounded in-isolate LRU Map (max MAX_ISOLATE_SOURCES, cleared monotonically on UTC day
 *   rollover) backed by Cloudflare's per-colo Cache API (caches.default, free) under a
 *   non-routable synthetic host (`https://site-visit.cache.internal/v1/...`), with TTLs
 *   strictly < 24h and clamped to 00:00 UTC. Never stores or awaits cross-request Promises.
 */
import { perTenant, tenantMap } from '@al-ummah/shared-types/per-tenant';

export const VISIT_PACE_WINDOW_MS = 60_000;
/** External/direct top-level HTML loads per minute above which a source is treated as automated. */
export const VISIT_PACE_LIMIT_PER_MINUTE = 15;
/** Flush cadence for subsequent automated hits from an already-flagged source in one isolate. */
export const AUTOMATED_FLUSH_BATCH = 10;
/** How long the resolved Secrets Store root secret is cached per isolate before re-checking. */
export const SECRET_CACHE_TTL_MS = 5 * 60_000;
const SECRET_RETRY_BACKOFF_MS = 30_000;
/** Maximum distinct source hashes kept in one Worker isolate's memory for the current UTC day. */
const MAX_ISOLATE_SOURCES = 5_000;
const PACE_CACHE_TTL_SECONDS = 120;
// tenant-safe cache: every key below has the visitor's host in it
const CACHE_ORIGIN = 'https://site-visit.cache.internal';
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
  /** Whether this source tripped the pace check today */
  automated: boolean;
  /** Whether we already emitted the first automated report for this source */
  automatedReported: boolean;
  /** Coalesced automated loads waiting for the next batch flush */
  pendingAutomated: number;
  /** Last minute bucket in which this isolate checked dailyUrl for cross-isolate automated promotion */
  lastDailyCheckMinute: number;
}

interface DailyKeyEntry {
  secret: string | null;
  key: CryptoKey;
}

interface CachedSecretEntry {
  value: string | null;
  expiresAt: number;
}

// Keep at most 2 UTC days in memory so midnight stragglers neither wipe nor re-rotate day D+1's key
const dailyKeys = tenantMap<string, DailyKeyEntry>();
const cachedSecret = perTenant<CachedSecretEntry | null>(() => null);
const trackedDay = perTenant(() => '');
const sources = tenantMap<string, SourceState>();

/** Clears isolate-local state (for unit tests). */
export function resetVisitGuardForTests(): void {
  dailyKeys.clear();
  cachedSecret.value = null;
  trackedDay.value = '';
  sources.clear();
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

async function fetchWorkerSecret(): Promise<string | null> {
  const { getCloudflareContext } = await import('@opennextjs/cloudflare');
  const cf = (await getCloudflareContext({ async: true })) as {
    env?: { INTERNAL_API_KEY?: string | { get(): Promise<string> } };
  };
  const binding = cf?.env?.INTERNAL_API_KEY;
  if (!binding) return null;
  const value = typeof binding === 'string' ? binding : await binding.get();
  return value || null;
}

/**
 * Resolves the HMAC root secret with a per-isolate TTL (~5 min). On a transient Secrets Store
 * error, keeps the last known secret rather than falling back to an ephemeral key and breaking
 * cross-isolate Cache API dedup.
 */
async function resolveSecret(now: number, fetcher: () => Promise<string | null>): Promise<string | null> {
  if (cachedSecret.value && now < cachedSecret.value.expiresAt) {
    return cachedSecret.value.value;
  }
  try {
    const value = (await fetcher()) || null;
    if (value) {
      cachedSecret.value = { value, expiresAt: now + SECRET_CACHE_TTL_MS };
      return value;
    }
    if (cachedSecret.value?.value) {
      cachedSecret.value = { value: cachedSecret.value.value, expiresAt: now + SECRET_RETRY_BACKOFF_MS };
      return cachedSecret.value.value;
    }
    cachedSecret.value = { value: null, expiresAt: now + SECRET_CACHE_TTL_MS };
    return null;
  } catch {
    if (cachedSecret.value?.value) {
      cachedSecret.value = { value: cachedSecret.value.value, expiresAt: now + SECRET_RETRY_BACKOFF_MS };
      return cachedSecret.value.value;
    }
    cachedSecret.value = { value: null, expiresAt: now + SECRET_RETRY_BACKOFF_MS };
    return null;
  }
}

async function dailyKeyFor(day: string, secret: string | null): Promise<CryptoKey> {
  const existing = dailyKeys.get(day);
  if (existing) {
    // Keep an existing key for this day when the secret matches, or when a transient failure
    // produced null while we already have a secret-derived key for this day.
    if (existing.secret === secret || (existing.secret !== null && secret === null)) {
      return existing.key;
    }
  }
  let rawDayKey: BufferSource;
  if (secret) {
    // Domain-separated subkey derived from INTERNAL_API_KEY + UTC day (matching skew-hop.ts)
    const root = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    rawDayKey = await crypto.subtle.sign('HMAC', root, encoder.encode(`${DAY_SALT_LABEL}\n${day}`));
  } else {
    // Ephemeral per-day random key kept only in isolate memory when no secret is bound
    rawDayKey = crypto.getRandomValues(new Uint8Array(32));
  }
  const key = await crypto.subtle.importKey('raw', rawDayKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const current = dailyKeys.get(day);
  if (current && (current.secret === secret || (current.secret !== null && secret === null))) {
    return current.key;
  }
  dailyKeys.set(day, { secret, key });
  // Retain at most the 2 newest UTC days to handle midnight stragglers without unbounded growth
  while (dailyKeys.size > 2) {
    const oldestDay = [...dailyKeys.keys()].sort()[0]!;
    dailyKeys.delete(oldestDay);
  }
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

function recordRollingTimestamp(state: SourceState, now: number): number {
  const cutoff = now - VISIT_PACE_WINDOW_MS;
  while (state.timestamps.length > 0 && state.timestamps[0]! < cutoff) {
    state.timestamps.shift();
  }
  state.timestamps.push(now);
  if (state.timestamps.length > VISIT_PACE_LIMIT_PER_MINUTE + 1) {
    state.timestamps.shift();
  }
  return state.timestamps.length;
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
  const host = new URL(request.url).hostname.toLowerCase();
  const cache = options.cache === undefined ? defaultEdgeCache() : (options.cache ?? undefined);
  const secret = await resolveSecret(now, options.getSecret ?? fetchWorkerSecret);
  const hash = await dailySourceHash(ip, request.headers.get('user-agent') ?? '', day, secret);

  return evaluateHash(host, day, hash, now, cache);
}

async function evaluateHash(
  host: string,
  day: string,
  hash: string,
  now: number,
  cache: VisitGuardCache | undefined,
): Promise<VisitGuardVerdict> {
  // Advance trackedDay monotonically: never wipe day D+1's entries if a day D straggler settles late
  if (day > trackedDay.value) {
    trackedDay.value = day;
    sources.clear();
  }

  const isCurrentDay = day === trackedDay.value;
  const dailyUrl = `${CACHE_ORIGIN}/v1/${host}/day/${day}/${hash}`;
  const minuteBucket = Math.floor(now / VISIT_PACE_WINDOW_MS);
  const ttlToMidnight = secondsUntilUtcMidnight(now);

  // Reserve the first visit synchronously in `sources` BEFORE any await so concurrent requests
  // from the same source in this isolate never race past dailyUrl and double-count, without
  // storing or awaiting another request's Promise (which workerd forbids across requests).
  let state = isCurrentDay ? sources.get(hash) : undefined;
  let reservedFirstVisit = false;
  if (!state) {
    state = {
      timestamps: [],
      automated: false,
      automatedReported: false,
      pendingAutomated: 0,
      lastDailyCheckMinute: minuteBucket,
    };
    reservedFirstVisit = true;
    if (isCurrentDay) rememberSource(hash, state);
  } else if (isCurrentDay) {
    rememberSource(hash, state);
  }

  const rollingCount = recordRollingTimestamp(state, now);

  if (reservedFirstVisit) {
    const cachedDaily = await readCacheJson<{ v?: number; automated?: boolean }>(cache, dailyUrl);
    state.lastDailyCheckMinute = minuteBucket;
    if (cachedDaily?.v !== 1) {
      // Genuine first load of the UTC day: skip paceUrl I/O completely (cannot exceed pace on load #1).
      // Do not clobber automated: true if a concurrent burst tripped while dailyUrl I/O was in flight.
      if (!state.automated) {
        await writeCacheJson(cache, dailyUrl, { v: 1, automated: false }, ttlToMidnight);
        if (state.automated) {
          await writeCacheJson(cache, dailyUrl, { v: 1, automated: true }, ttlToMidnight);
        }
      }
      return { kind: 'visit', count: 1 };
    }
    if (cachedDaily.automated) {
      state.automated = true;
      state.automatedReported = true;
    }
  } else if (!state.automated && state.lastDailyCheckMinute !== minuteBucket) {
    // Re-check dailyUrl at most once per minute bucket so a warm isolate picks up an automated
    // flag written by a sibling isolate in the same colo.
    state.lastDailyCheckMinute = minuteBucket;
    const cachedDaily = await readCacheJson<{ v?: number; automated?: boolean }>(cache, dailyUrl);
    if (cachedDaily?.v === 1 && cachedDaily.automated) {
      state.automated = true;
      state.automatedReported = true;
    }
  }

  // Repeat load (or straggler that hit dailyUrl): run cross-isolate minute-bucket pace check
  if (!state.automated) {
    const paceUrl = `${CACHE_ORIGIN}/v1/${host}/pace/${day}/${minuteBucket}/${hash}`;
    const cachedPace = await readCacheJson<{ c?: number }>(cache, paceUrl);
    const remoteCount = typeof cachedPace?.c === 'number' && Number.isFinite(cachedPace.c) ? cachedPace.c : 0;
    // Keep the fixed-minute bucket independent of the rolling isolate window so minute M's loads
    // never stretch minute M+1's window beyond 60s.
    const remoteNext = remoteCount + 1;
    const paceTtl = Math.min(PACE_CACHE_TTL_SECONDS, ttlToMidnight);
    await writeCacheJson(cache, paceUrl, { c: remoteNext }, paceTtl);

    if (Math.max(rollingCount, remoteNext) > VISIT_PACE_LIMIT_PER_MINUTE) {
      state.automated = true;
      await writeCacheJson(cache, dailyUrl, { v: 1, automated: true }, ttlToMidnight);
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

  return { kind: 'skip', count: 0 };
}
