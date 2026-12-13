/**
 * Live updates in the videos admin (docs/admin/LIVE_OPS.md, Part B).
 *
 * Producers (api-videos, admin-api, processor, media, the ops collector) send
 * events to the realtime worker's `/broadcast` on `admin:<topic>` channels.
 * The realtime worker checks the subscriber's role per topic, never lets a
 * client publish there, and coalesces each topic to at most one update per
 * second: the latest event per `key` wins and the batch goes out as one
 * `admin.update` message.
 *
 * Events are hints, not the source of truth: a page patches what it shows or
 * refetches its own API. Missing one is never wrong.
 */
import { pokeJobs, type JobsQueueEnv } from './jobs-dashboard/emit.ts';
import { isAdmin, isModerator, isSuperAdmin } from './roles.ts';

/** Who may subscribe to a topic. */
export type AdminLiveLevel = 'super' | 'admin' | 'moderator';

const LEVEL_RANK: Record<AdminLiveLevel, number> = { moderator: 0, admin: 1, super: 2 };

export const ADMIN_LIVE_TOPICS = {
  /** Admin jobs: purges, transfers, erasures, rebuilds, repairs. */
  jobs: 'admin',
  /** R2 transcode status per video and "transcoding now" counts. */
  media: 'admin',
  /** Queue backlog. */
  queues: 'admin',
  /** Upload and encode status. */
  uploads: 'admin',
  /** New error groups, needs-action items and counts. */
  errors: 'admin',
  /** Reports, AI flags, contact and auth requests queues changed. */
  moderation: 'moderator',
  /** Refresh hint with no notification or recipient data. */
  notifications: 'moderator',
  /** Live-stream sessions starting and stopping. */
  live: 'admin',
  /** Platform metrics: threshold alerts and new collector data. */
  ops: 'admin',
  /**
   * The events of the topics below about items only super admins see (under a takedown), each with `of`, its topic.
   * Clients route them to that topic's listeners (restrictedAdminLiveEvent).
   */
  restricted: 'super',
} as const satisfies Record<string, AdminLiveLevel>;

export type AdminLiveTopic = keyof typeof ADMIN_LIVE_TOPICS;

export const ADMIN_LIVE_PREFIX = 'admin:';
/** Shortest gap between two updates of one topic. */
export const ADMIN_LIVE_INTERVAL_MS = 1000;
/** Most events one update carries; beyond that subscribers get `resync`. */
export const ADMIN_LIVE_MAX_EVENTS = 50;
/** Largest event (JSON characters) carried as is; bigger ones are cut to `{ kind, key, truncated }`. */
export const ADMIN_LIVE_MAX_EVENT_CHARS = 2048;
/** How long a producer waits for the realtime worker. */
export const ADMIN_LIVE_PUBLISH_TIMEOUT_MS = 3000;
/** Message type of a coalesced update. */
export const ADMIN_LIVE_UPDATE = 'admin.update';

export function adminLiveChannel(topic: AdminLiveTopic): string {
  return `${ADMIN_LIVE_PREFIX}${topic}`;
}

export function isAdminLiveChannel(channel: string): boolean {
  return channel.startsWith(ADMIN_LIVE_PREFIX);
}

/** The topic of an `admin:<topic>` channel, or null for an unknown one. */
export function adminLiveTopicOf(channel: string): AdminLiveTopic | null {
  if (!isAdminLiveChannel(channel)) return null;
  const topic = channel.slice(ADMIN_LIVE_PREFIX.length);
  return Object.prototype.hasOwnProperty.call(ADMIN_LIVE_TOPICS, topic) ? (topic as AdminLiveTopic) : null;
}

/** The admin level a token's roles give: 'super', 'admin', 'moderator', or null. */
export function adminLevelOf(roles: unknown): AdminLiveLevel | null {
  if (isSuperAdmin(roles)) return 'super';
  if (isAdmin(roles)) return 'admin';
  if (isModerator(roles)) return 'moderator';
  return null;
}

/** True when `level` may subscribe to `channel` (a known admin topic only). */
export function canSubscribeAdminLive(level: AdminLiveLevel | null | undefined, channel: string): boolean {
  const topic = adminLiveTopicOf(channel);
  if (!topic || !level) return false;
  return LEVEL_RANK[level] >= LEVEL_RANK[ADMIN_LIVE_TOPICS[topic]];
}

/**
 * One event. `kind` names it; `key` identifies what it is about, and a later
 * event with the same key within the interval replaces the earlier one
 * (`job:<id>`, `counts`, `backlog:<queue>`). Without a key, `kind` is the key.
 */
export interface AdminLiveEvent {
  kind: string;
  key?: string;
  [field: string]: unknown;
}

/** The jobs dashboard's own event: a job's projection moved (docs/admin/JOBS-DASHBOARD.md). Never a change of its source. */
export const JOB_HEAD_EVENT = 'job-head';
/** Topics whose events come with a change of a job row: the jobs dashboard reads its outbox then */
const JOB_TOPICS: readonly AdminLiveTopic[] = ['jobs', 'media', 'uploads', 'restricted'];

/** What subscribers receive: the envelope's `data`. */
export interface AdminLiveUpdate {
  type: typeof ADMIN_LIVE_UPDATE;
  topic: AdminLiveTopic;
  events: AdminLiveEvent[];
  /** True when events were dropped: refetch instead of patching. */
  resync?: boolean;
}

/** The topics whose events about such items go on `restricted` instead. */
export const RESTRICTED_ADMIN_LIVE_TOPICS = ['media', 'uploads', 'jobs'] as const satisfies readonly AdminLiveTopic[];
export type RestrictedAdminLiveTopic = (typeof RESTRICTED_ADMIN_LIVE_TOPICS)[number];

/** A `topic` event for `restricted`: `of` names the topic; the key is kept apart from other topics' keys. */
export function restrictedAdminLiveEvent(topic: RestrictedAdminLiveTopic, event: AdminLiveEvent): AdminLiveEvent {
  return { ...event, of: topic, key: `${topic}|${adminLiveEventKey(event)}` };
}

/** A `restricted` event as its own topic's (null when it names none): `of` and the key's prefix dropped. */
export function unrestrictedAdminLiveEvent(event: AdminLiveEvent): { topic: RestrictedAdminLiveTopic; event: AdminLiveEvent } | null {
  const topic = event.of;
  if (typeof topic !== 'string' || !(RESTRICTED_ADMIN_LIVE_TOPICS as readonly string[]).includes(topic)) return null;
  const { of: _of, ...rest } = event;
  const key = typeof event.key === 'string' && event.key.startsWith(`${topic}|`) ? event.key.slice(topic.length + 1) : undefined;
  return { topic: topic as RestrictedAdminLiveTopic, event: { ...rest, ...(key !== undefined ? { key } : {}) } as AdminLiveEvent };
}

/** Sends one event to its topic, or to `restricted` when it is about an item only super admins see. */
export function publishAdminLiveFor(env: AdminLiveEnv, topic: RestrictedAdminLiveTopic, restricted: boolean, event: AdminLiveEvent, fetcher?: typeof fetch): Promise<boolean> {
  return restricted ? publishAdminLive(env, 'restricted', restrictedAdminLiveEvent(topic, event), fetcher) : publishAdminLive(env, topic, event, fetcher);
}

export function adminLiveEventKey(event: AdminLiveEvent): string {
  return event.key ?? event.kind;
}

/** An event small enough to hold: one over ADMIN_LIVE_MAX_EVENT_CHARS keeps only kind and key (the page refetches). */
export function boundedAdminLiveEvent(event: AdminLiveEvent): AdminLiveEvent {
  if (JSON.stringify(event).length <= ADMIN_LIVE_MAX_EVENT_CHARS) return event;
  return { kind: String(event.kind).slice(0, 100), key: adminLiveEventKey(event).slice(0, 200), truncated: true };
}

/**
 * Merges pending events with new ones, latest per key wins, keeping first-seen
 * order. Returns at most `max` events and whether any were dropped.
 */
export function coalesceAdminLiveEvents(
  pending: readonly AdminLiveEvent[],
  incoming: readonly AdminLiveEvent[],
  max = ADMIN_LIVE_MAX_EVENTS,
): { events: AdminLiveEvent[]; overflow: boolean } {
  const byKey = new Map<string, AdminLiveEvent>();
  for (const e of [...pending, ...incoming.map(boundedAdminLiveEvent)]) byKey.set(adminLiveEventKey(e), e);
  const events = [...byKey.values()];
  return events.length > max ? { events: events.slice(-max), overflow: true } : { events, overflow: false };
}

/** The `/broadcast` item for one topic's events (the envelope the web clients route on). */
export function adminLiveItem(topic: AdminLiveTopic, events: AdminLiveEvent[], now = Date.now()) {
  const channel = adminLiveChannel(topic);
  return { channel, message: { type: ADMIN_LIVE_UPDATE, channel, timestamp: now, data: { type: ADMIN_LIVE_UPDATE, topic, events } } };
}

type SecretLike = string | { get(): Promise<string> } | undefined | unknown;

export interface AdminLiveEnv extends JobsQueueEnv {
  WEBSOCKET_URL?: string;
  INTERNAL_API_KEY?: SecretLike;
}

async function secretValue(binding: SecretLike): Promise<string> {
  if (!binding) return '';
  if (typeof binding === 'string') return binding;
  const b = binding as { get?: () => Promise<string> };
  return typeof b.get === 'function' ? (await b.get()) ?? '' : '';
}

/**
 * Sends events to `admin:<topic>`. Never throws; returns false when it could
 * not (no realtime URL or key configured, or the realtime worker refused).
 * Run it inside `waitUntil` so a request never waits on it. Where the jobs queue is bound it also asks
 * the jobs dashboard to read what changed.
 */
export async function publishAdminLive(
  env: AdminLiveEnv,
  topic: AdminLiveTopic,
  events: AdminLiveEvent | AdminLiveEvent[],
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  const list = Array.isArray(events) ? events : [events];
  if (env?.JOBS_QUEUE && JOB_TOPICS.includes(topic) && list.some((e) => e.kind !== JOB_HEAD_EVENT)) await pokeJobs(env, 'search');
  if (!env?.WEBSOCKET_URL || list.length === 0) return false;
  try {
    const key = await secretValue(env.INTERNAL_API_KEY);
    if (!key) return false;
    const base = env.WEBSOCKET_URL.replace(/^ws(s?):/, 'http$1:').replace(/\/ws\/?$/, '').replace(/\/$/, '');
    const res = await fetcher(`${base}/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
      body: JSON.stringify({ items: [adminLiveItem(topic, list.map(boundedAdminLiveEvent))] }),
      signal: AbortSignal.timeout(ADMIN_LIVE_PUBLISH_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}
