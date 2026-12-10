/**
 * Error groups in REPORTS_DB (migration 0009). Ingest folds each scrubbed
 * event into its group (by fingerprint), counts it per release and per hour,
 * tracks affected users, keeps a bounded set of raw samples and the
 * reference → group map, and reopens a resolved group when it recurs in a
 * newer release. The admin Errors page reads and updates groups here.
 */
import { containsPattern, DEFAULT_ERROR_RETENTION_DAYS, ERASED_USER_ID, eraseTombstoneKey, effectiveErrorDays } from '@al-ummah/shared-types';
import {
  culprit as culpritOf,
  fingerprint as fingerprintOf,
  hash64,
  idsFromRoute,
  isChildSafetyErrorKey,
  normalizeMessage,
  normalizeRoute,
  workerNameFor,
  type ErrorContext,
  parseStack,
  type ErrorEventInput,
  type ErrorStatus,
  type NeedsActionStatus,
  type StackFrame,
} from '@al-ummah/shared-types';
import type { D1Database, D1PreparedStatement } from './types';

export const ERROR_SAMPLE_LIMITS = {
  /** Samples always kept for a new group before sampling starts */
  alwaysKeep: 20,
  /** Probability a later background occurrence is stored as a sample */
  sampleRate: 0.1,
  /** Samples kept per group (oldest trimmed) */
  maxPerGroup: 50,
  /** Distinct users counted per group */
  maxUsers: 10_000,
} as const;

export const ERROR_RATE_LIMITS = {
  /** Events per client IP per minute through the apps' /api/errors routes */
  perIpMinute: 60,
  /** Events per group per minute stored in full (the rest only add to counts) */
  perGroupMinute: 120,
} as const;

/** The default Errors page retention; admins change it in Platform settings → Retention (effectiveErrorDays()). */
export const ERROR_RETENTION_DAYS = DEFAULT_ERROR_RETENTION_DAYS;

/** An ISO date or date-time version (NeedsActionInput.version), the only kind with an age. */
const ISO_VERSION = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * True when a versioned update is older than the error retention (#2288): the resolve watermarks
 * that order it (error_action_versions) are pruned after the error retention, so it could no
 * longer be told apart from a newer update and is ignored instead. Unversioned and non-ISO
 * versions have no age and are never stale.
 */
export function isStaleActionVersion(version: string | null | undefined, now: Date, days = effectiveErrorDays(now.getTime())): boolean {
  if (!version || !ISO_VERSION.test(version)) return false;
  const at = Date.parse(version);
  return Number.isFinite(at) && at < now.getTime() - days * 86400_000;
}

export interface ErrorGroupRow {
  id: string;
  fingerprint: string;
  environment: string;
  app: string;
  kind: string;
  name: string | null;
  message: string;
  culprit: string | null;
  route: string | null;
  status: ErrorStatus;
  occurrences: number;
  users: number;
  samples: number;
  first_seen: string;
  last_seen: string;
  first_release: string | null;
  last_release: string | null;
  resolved_at: string | null;
  resolved_release: string | null;
  regressed_at: string | null;
  assignee_id: string | null;
  assignee_email: string | null;
  last_alert_at: string | null;
  test: number;
  updated_at: string;
  /** Who resolved or ignored the group, and when (migration 0019; the History tab) */
  handled_by_id?: string | null;
  handled_by_email?: string | null;
  handled_at?: string | null;
}

export interface ErrorEventRow {
  id: string;
  group_id: string;
  ref: string;
  kind: string;
  occurred_at: string;
  received_at: string;
  count: number;
  release: string | null;
  worker_version: string | null;
  environment: string | null;
  route: string | null;
  method: string | null;
  status: number | null;
  locale: string | null;
  theme: string | null;
  browser: string | null;
  os: string | null;
  user_id: string | null;
  request_id: string | null;
  name: string | null;
  message: string;
  stack: string | null;
  symbolicated_stack: string | null;
  shown: number;
  extra_json: string | null;
  /** eventContext() as JSON (migration 0037); null on events stored before it */
  context_json: string | null;
  /** context.origin.surface / .source (migration 0040), for the Origin filter */
  origin_surface?: string | null;
  origin_source?: string | null;
  /** Attached R2 diagnostic log metadata (migration 0057), joined by ref */
  diagnostic_size_bytes?: number | null;
  diagnostic_entry_count?: number | null;
}

export interface ErrorActivityRow {
  id: string;
  group_id: string;
  kind: 'created' | 'status' | 'assign' | 'note' | 'reopened' | 'alert' | 'retry' | 'item';
  from_status: string | null;
  to_status: string | null;
  body: string | null;
  actor_id: string | null;
  actor_email: string | null;
  created_at: string;
}

export interface IngestContext {
  now: Date;
  /** Environment of this admin-api (events that do not name one get it) */
  environment: string;
  /** Keyed hash of the reporting client's IP + browser (client events), for anonymous user counts */
  clientKey?: string;
  browser?: string;
  os?: string;
  /** Original-source frames for an event, when its release's source maps are available */
  symbolicate?: (e: ErrorEventInput, frames: StackFrame[]) => Promise<StackFrame[] | null>;
  random?: () => number;
  /** False for browser-sourced batches: their retry specs are dropped. */
  trustedRetry?: boolean;
}

export interface IngestOutcome {
  accepted: number;
  rateLimited: number;
  /** Groups created by this batch (alert candidates) */
  created: ErrorGroupRow[];
  /** Groups whose occurrences this hour spiked (alert candidates) */
  spiking: ErrorGroupRow[];
  /** Groups reopened because they recurred in a newer release */
  reopened: string[];
  openedActions?: { groupId: string; ref: string; app: string }[];
  /** Child safety items that are new or came back (moderation/safetyMail.ts); their groups are never in `created` or `spiking` */
  safety: { groupId: string; key: string; itemUrl: string | null }[];
}

const id = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
const hourOf = (d: Date) => d.toISOString().slice(0, 13);
const minuteOf = (d: Date) => d.toISOString().slice(0, 16);

/**
 * Fixed-window counter: adds `by` to the bucket and returns the new count.
 * One statement, so concurrent requests cannot both pass under a limit.
 */
export async function bumpRate(db: D1Database, bucket: string, expiresAt: Date, by = 1): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO error_rate (bucket, count, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = count + excluded.count
       RETURNING count`,
    )
    .bind(bucket, by, expiresAt.toISOString())
    .first<{ count: number }>();
  return row?.count ?? by;
}

/**
 * Per-client limit of the browser routes (checked when a batch is received,
 * before it is queued). Returns how many of `n` events may go through.
 */
export async function allowClientEvents(db: D1Database, clientKey: string, n: number, now: Date): Promise<number> {
  const count = await bumpRate(db, `ip:${clientKey}:${minuteOf(now)}`, new Date(now.getTime() + 120_000), n);
  if (count <= ERROR_RATE_LIMITS.perIpMinute) return n;
  return Math.max(0, ERROR_RATE_LIMITS.perIpMinute - (count - n));
}

/** Group id: stable per environment + fingerprint, so concurrent first occurrences land in one row. */
export const groupIdFor = (environment: string, fingerprint: string) => `eg_${hash64(`${environment}\n${fingerprint}`)}`;

/** True when `release` was first seen after `than` (both of this app in this environment). */
async function isNewerRelease(db: D1Database, env: string, app: string, release: string, than: string | null, resolvedAt: string | null): Promise<boolean> {
  if (!release || release === than) return false;
  const rows = await db
    .prepare('SELECT release, first_seen FROM error_releases WHERE environment = ? AND app = ? AND release IN (?, ?)')
    .bind(env, app, release, than ?? '')
    .all<{ release: string; first_seen: string }>();
  const seen = new Map((rows.results ?? []).map((r) => [r.release, r.first_seen]));
  const mine = seen.get(release);
  if (!mine) return false;
  const theirs = than ? seen.get(than) : undefined;
  if (theirs) return mine > theirs;
  // Resolved without a known release: newer means first seen after the resolution
  return !!resolvedAt && mine > resolvedAt;
}

/**
 * What the detail page shows to act on the event (context_json): the reporter's context
 * (ids, failed upstream call, breadcrumbs, queue job) plus what ingest knows itself: the
 * Worker script of the app in this environment and the video/channel ids in the route.
 */
export function eventContext(e: Pick<ErrorEventInput, 'app' | 'route' | 'context'>, environment: string): ErrorContext | undefined {
  const c: ErrorContext = { ...(e.context ?? {}) };
  if (!c.worker) {
    const worker = workerNameFor(e.app, environment);
    if (worker) c.worker = worker;
  }
  const ids = idsFromRoute(e.route);
  if (!c.videoId && ids.videoId) c.videoId = ids.videoId;
  if (!c.channelId && ids.channelId) c.channelId = ids.channelId;
  return Object.keys(c).length ? c : undefined;
}

function contextJson(e: ErrorEventInput, environment: string): string | null {
  const c = eventContext(e, environment);
  return c ? JSON.stringify(c).slice(0, 6000) : null;
}

/** extra keys that identify a person; dropped from an erased user's events (as the processor's erasure does). */
const IDENTIFYING_EXTRA_KEYS = ['email', 'userEmail', 'name', 'userName', 'displayName', 'ip', 'ipAddress', 'userId', 'user_id'];

/** The batch's user ids that have an erase tombstone (REPORTS_DB erased_users, primary-key lookups). */
export async function erasedUserIds(db: D1Database, events: Pick<ErrorEventInput, 'userId'>[]): Promise<Set<string>> {
  const ids = [...new Set(events.map((e) => e.userId).filter((id): id is string => !!id && id !== ERASED_USER_ID))];
  const out = new Set<string>();
  if (ids.length === 0) return out;
  const keyOf = new Map<string, string>();
  for (const id of ids) keyOf.set(await eraseTombstoneKey(id), id);
  const keys = [...keyOf.keys()];
  for (let i = 0; i < keys.length; i += 50) {
    const part = keys.slice(i, i + 50);
    const rows = await db
      .prepare(`SELECT user_key FROM erased_users WHERE user_key IN (${part.map(() => '?').join(',')})`)
      .bind(...part)
      .all<{ user_key: string }>();
    for (const row of rows.results ?? []) out.add(keyOf.get(row.user_key)!);
  }
  return out;
}

/** The event without its person: the erased marker as user, identifying extra keys removed. */
function anonymisedEvent(e: ErrorEventInput): ErrorEventInput {
  const extra = e.extra ? Object.fromEntries(Object.entries(e.extra).filter(([k]) => !IDENTIFYING_EXTRA_KEYS.includes(k))) : e.extra;
  return { ...e, userId: ERASED_USER_ID, extra };
}

const RETIRED_CAPTION_REVIEW_PREFIX = 'caption-translation-review:';
const DAILY_CAPTION_BUDGET_KEY = /^caption-budget:\d{4}-\d{2}-\d{2}$/;

export async function ingestErrorEvents(db: D1Database, events: ErrorEventInput[], ctx: IngestContext): Promise<IngestOutcome> {
  const out: IngestOutcome = { accepted: 0, rateLimited: 0, created: [], spiking: [], reopened: [], openedActions: [], safety: [] };
  const now = ctx.now;
  const nowIso = now.toISOString();
  const random = ctx.random ?? Math.random;

  // Erase tombstones (#1255): a report about an account erased since (a page still open) is stored anonymised
  const erased = await erasedUserIds(db, events);

  for (const reported of events) {
    // During rollout or queue replay, older processors may still report creator-only review.
    if (reported.app === 'processor' && reported.action?.key.startsWith(RETIRED_CAPTION_REVIEW_PREFIX)) continue;
    const original = reported.userId && erased.has(reported.userId) ? anonymisedEvent(reported) : reported;
    // Browser batches are untrusted: admin-api's own environment, and their item keys live in a
    // separate "browser:" namespace so they can never update an item a Worker reported
    const e =
      ctx.trustedRetry === false
        ? { ...original, environment: undefined, action: original.action ? { ...original.action, key: `browser:${original.action.key}`.slice(0, 160), retry: undefined } : undefined }
        : original;
    const environment = e.environment || ctx.environment;
    const occurredAt = e.occurredAt && Math.abs(Date.parse(e.occurredAt) - now.getTime()) < 86400_000 ? e.occurredAt : nowIso;
    const count = e.count ?? 1;
    const raw = parseStack(e.stack);
    const mapped = ctx.symbolicate && raw.length ? await ctx.symbolicate(e, raw).catch(() => null) : null;
    const frames = mapped ?? raw;
    const desktopApp = e.extra?.desktopApp;
    const desktopPlatform = e.extra?.platform;
    const desktopFingerprint = e.extra?.desktopFingerprint;
    const hasDesktopFingerprint = e.app === 'desktop' && e.kind === 'crash'
      && e.extra?.telemetryEvent === 'desktop_crash'
      && typeof desktopApp === 'string' && typeof desktopPlatform === 'string'
      && typeof desktopFingerprint === 'string' && /^fp_[a-f0-9]{64}$/.test(desktopFingerprint);
    // Needs-action items group by source + title (the message is the varying failure reason)
    const fp = e.action
      ? fingerprintOf({ app: e.app, name: `action:${e.action.source}`, message: e.action.title })
      : hasDesktopFingerprint
        ? hash64(JSON.stringify(['desktop_crash', desktopApp, desktopPlatform, e.name, desktopFingerprint]))
        : fingerprintOf({ app: e.app, name: e.name, message: e.message, route: e.route, frames });
    const gid = groupIdFor(environment, fp);
    const route = normalizeRoute(e.route) || null;

    const dailyNoticeKey = e.app === 'processor' && e.kind === 'action' && e.action && DAILY_CAPTION_BUDGET_KEY.test(e.action.key)
      ? e.action.key : null;
    const groupWrite = db
      .prepare(
        `INSERT INTO error_groups (id, fingerprint, environment, app, kind, name, message, culprit, route, status, occurrences, users, samples,
                                   first_seen, last_seen, first_release, last_release, test, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, 0, 0, ?, ?, ?, ?, ?, ?
         WHERE ? IS NULL OR NOT EXISTS (SELECT 1 FROM error_actions WHERE environment = ? AND item_key = ?)
         ON CONFLICT(environment, fingerprint) DO UPDATE SET
           occurrences = occurrences + excluded.occurrences,
           -- Events can arrive out of order (browser batches, retries, up to a day late): first/last seen
           -- and their releases follow the event times, not the arrival order. Before, an older event
           -- arriving later left "First seen" at the newest event while the timeline drew it hours back
           first_seen = MIN(first_seen, excluded.first_seen),
           last_seen = MAX(last_seen, excluded.last_seen),
           last_release = CASE WHEN excluded.last_seen >= last_seen THEN COALESCE(excluded.last_release, last_release) ELSE COALESCE(last_release, excluded.last_release) END,
           first_release = CASE WHEN excluded.first_seen < first_seen THEN COALESCE(excluded.first_release, first_release) ELSE COALESCE(first_release, excluded.first_release) END,
           message = excluded.message,
           kind = excluded.kind,
           culprit = COALESCE(excluded.culprit, culprit),
           test = MIN(test, excluded.test),
           updated_at = excluded.updated_at
         RETURNING *`,
      )
      .bind(gid, fp, environment, e.app, e.kind, e.name ?? null, e.action ? e.action.title : e.message, e.action ? `${e.action.source}${e.action.itemType ? ` · ${e.action.itemType}` : ''}` : culpritOf({ app: e.app, message: e.message, route: e.route, frames }) || null, route, count, occurredAt, occurredAt, e.release ?? null, e.release ?? null, e.test ? 1 : 0, nowIso, dailyNoticeKey, environment, dailyNoticeKey);
    // Commit the first daily occurrence and its item together. The item is the durable
    // deduplication key even after resolution, including for notices written before this change.
    const group = dailyNoticeKey
      ? (await db.batch<ErrorGroupRow>([groupWrite, prepareActionItem(db, gid, environment, e, nowIso, true, true)]))[0]?.results?.[0]
      : await groupWrite.first<ErrorGroupRow>();
    if (!group) continue;
    out.accepted += 1;
    const isNew = group.occurrences === count && group.samples === 0;

    const hour = hourOf(new Date(occurredAt));
    const refUserId = e.userId && e.userId !== ERASED_USER_ID ? e.userId : null;
    const writes: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO error_hourly (group_id, hour, occurrences) VALUES (?, ?, ?)
           ON CONFLICT(group_id, hour) DO UPDATE SET occurrences = occurrences + excluded.occurrences`,
        )
        .bind(gid, hour, count),
      db.prepare('INSERT OR IGNORE INTO error_refs (ref, group_id, event_id, user_id, created_at) VALUES (?, ?, NULL, ?, ?)').bind(e.ref, gid, refUserId, nowIso),
    ];
    if (e.release) {
      writes.push(
        db.prepare('INSERT OR IGNORE INTO error_releases (environment, app, release, first_seen) VALUES (?, ?, ?, ?)').bind(environment, e.app, e.release, nowIso),
        db
          .prepare(
            `INSERT INTO error_group_releases (group_id, release, occurrences, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(group_id, release) DO UPDATE SET occurrences = occurrences + excluded.occurrences, first_seen = MIN(first_seen, excluded.first_seen), last_seen = MAX(last_seen, excluded.last_seen)`,
          )
          .bind(gid, e.release, count, occurredAt, occurredAt),
      );
    }
    if (isNew) {
      writes.push(
        db
          .prepare("INSERT INTO error_group_activity (id, group_id, kind, to_status, created_at) VALUES (?, ?, 'created', 'new', ?)")
          .bind(id('ega'), gid, nowIso),
      );
    }
    await db.batch(writes);

    // Affected users: the account, else the anonymous client key
    const userKey = e.userId === ERASED_USER_ID ? null : (e.userId ?? (ctx.clientKey ? `anon:${ctx.clientKey}` : null));
    if (userKey && group.users < ERROR_SAMPLE_LIMITS.maxUsers) {
      const added = await db.prepare('INSERT OR IGNORE INTO error_group_users (group_id, user_key) VALUES (?, ?)').bind(gid, userKey).run();
      if (((added.meta as { changes?: number } | undefined)?.changes ?? 0) > 0) {
        await db.prepare('UPDATE error_groups SET users = users + 1 WHERE id = ?').bind(gid).run();
        group.users += 1;
      }
    }

    // Recurred after being resolved, in a newer release: back to new
    if (group.status === 'resolved' && e.release && !e.test) {
      if (await isNewerRelease(db, environment, e.app, e.release, group.resolved_release, group.resolved_at)) {
        await db.batch([
          db.prepare("UPDATE error_groups SET status = 'new', regressed_at = ?, updated_at = ? WHERE id = ? AND status = 'resolved'").bind(nowIso, nowIso, gid),
          db
            .prepare("INSERT INTO error_group_activity (id, group_id, kind, from_status, to_status, body, created_at) VALUES (?, ?, 'reopened', 'resolved', 'new', ?, ?)")
            .bind(id('ega'), gid, `Recurred in release ${e.release}`, nowIso),
        ]);
        group.status = 'new';
        group.regressed_at = nowIso;
        out.reopened.push(gid);
      }
    }

    // Needs-action item: one row per key; a repeat updates it and reopens it if it was closed
    const childSafety = !!e.action && isChildSafetyErrorKey(e.action.key);
    if (e.action) {
      const reopenedItem = dailyNoticeKey !== null || await upsertActionItem(db, gid, environment, e, nowIso, ctx.trustedRetry !== false);
      if (reopenedItem && !childSafety && !e.test && !e.action.key.startsWith('ops-cost:')) {
        out.openedActions?.push({ groupId: gid, ref: e.ref, app: e.app });
      }
      if (reopenedItem && childSafety && !e.test) out.safety.push({ groupId: gid, key: e.action.key, itemUrl: e.action.itemUrl ?? null });
      if (reopenedItem && (group.status === 'resolved' || group.status === 'acknowledged') && !e.test) {
        await db.batch([
          db.prepare("UPDATE error_groups SET status = 'new', regressed_at = ?, updated_at = ? WHERE id = ?").bind(nowIso, nowIso, gid),
          db
            .prepare("INSERT INTO error_group_activity (id, group_id, kind, from_status, to_status, body, created_at) VALUES (?, ?, 'reopened', ?, 'new', ?, ?)")
            .bind(id('ega'), gid, group.status, `Needs action: ${e.action.title} (${e.action.key})`, nowIso),
        ]);
        out.reopened.push(gid);
        group.status = 'new';
      }
    }

    // Sample: always for what a user saw, for a new group's first ones, then sampled; never above the per-minute cap.
    // Check sampling before bumping error_rate so unsampled background repeats don't write error_rate rows.
    const wantSample = e.shown || group.samples < ERROR_SAMPLE_LIMITS.alwaysKeep || random() < ERROR_SAMPLE_LIMITS.sampleRate;
    const keep =
      wantSample &&
      (await bumpRate(db, `grp:${gid}:${minuteOf(now)}`, new Date(now.getTime() + 120_000))) <= ERROR_RATE_LIMITS.perGroupMinute;
    if (keep) {
      const eventId = id('ev');
      const symbolicated = mapped ? formatSymbolicated(e, mapped) : null;
      await db.batch([
        db
          .prepare(
            `INSERT INTO error_events (id, group_id, ref, kind, occurred_at, received_at, count, release, worker_version, environment, route, method, status,
                                       locale, theme, browser, os, user_id, request_id, name, message, stack, symbolicated_stack, shown, extra_json, context_json, origin_surface, origin_source)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            eventId, gid, e.ref, e.kind, occurredAt, nowIso, count, e.release ?? null, e.workerVersion ?? null, environment, e.route ?? null, e.method ?? null, e.status ?? null,
            e.locale ?? null, e.theme ?? null, ctx.browser || null, ctx.os || null, e.userId ?? null, e.requestId ?? null, e.name ?? null, e.message, e.stack ?? null,
            symbolicated, e.shown ? 1 : 0, e.extra ? JSON.stringify(e.extra) : null, contextJson(e, environment), e.context?.origin?.surface ?? null, e.context?.origin?.source ?? null,
          ),
        db
          .prepare('UPDATE error_refs SET event_id = COALESCE(event_id, ?) WHERE ref = ? AND group_id = ? AND (user_id IS NULL OR user_id IS ?)')
          .bind(eventId, e.ref, gid, refUserId),
        db.prepare('UPDATE error_groups SET samples = samples + 1 WHERE id = ?').bind(gid),
      ]);
      group.samples += 1;
      if (group.samples > ERROR_SAMPLE_LIMITS.maxPerGroup) {
        await db.batch([
          db
            .prepare('DELETE FROM error_events WHERE group_id = ? AND id NOT IN (SELECT id FROM error_events WHERE group_id = ? ORDER BY occurred_at DESC LIMIT ?)')
            .bind(gid, gid, ERROR_SAMPLE_LIMITS.maxPerGroup),
          db.prepare('UPDATE error_groups SET samples = (SELECT COUNT(*) FROM error_events WHERE group_id = ?) WHERE id = ?').bind(gid, gid),
        ]);
      }
    }

    // Super admins alone are told of these (moderation/safetyMail.ts), whatever became of the item
    if (childSafety || (e.kind === 'action' && e.action?.itemType === 'ops-cost')) continue;
    if (isNew) out.created.push(group);
    else if (!e.test && (await isSpiking(db, gid, hour))) out.spiking.push(group);
  }
  return out;
}

export interface ErrorActionRow {
  id: string;
  /** NeedsActionInput.version of the last update applied (migration 0062) */
  version?: string | null;
  group_id: string;
  environment: string;
  item_key: string;
  app: string;
  source: string;
  title: string;
  detail: string | null;
  item_type: string | null;
  item_id: string | null;
  item_url: string | null;
  retry_json: string | null;
  retry_label: string | null;
  status: NeedsActionStatus;
  occurrences: number;
  attempts: number;
  last_attempt_at: string | null;
  last_attempt_result: string | null;
  last_attempt_by: string | null;
  last_ref: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  /** The item's cause (migration 0059, causeKeyFor); null on rows the sweep has not backfilled yet */
  cause_key?: string | null;
  /** The Retry all run that queued it (migration 0059) */
  retry_run?: string | null;
}

/** A cause id: `ec_` + 16 hex (causeKeyFor). */
export const CAUSE_KEY = /^ec_[0-9a-f]{16}$/;

/**
 * The cause of a needs-action item (#2198): its group (the reporter, source and title: one kind of
 * failure) plus the failure reason without the ids, numbers, quoted values and URLs that differ per
 * item. 170 dead letters of one job kind failing the same way are one cause; a rate limit and a
 * quality check failing caption translations are two.
 */
export function causeKeyFor(groupId: string, reason: string | null | undefined): string {
  const normalised = normalizeMessage((reason ?? '').trim()).toLowerCase().replace(/\s+/g, ' ').slice(0, 300);
  return `ec_${hash64(`${groupId}\n${normalised}`)}`;
}

/**
 * Inserts or updates the item of a needs-action event. Returns true when the
 * item is new or came back after being resolved/dismissed (needs an admin again).
 */
async function upsertActionItem(db: D1Database, gid: string, environment: string, e: ErrorEventInput, nowIso: string, trustedRetry: boolean): Promise<boolean> {
  const a = e.action!;
  // Older than the retention: a newer resolve's watermark may already be pruned, so it can't reopen anything
  if (isStaleActionVersion(a.version, new Date(nowIso))) return false;
  const before = await db
    .prepare('SELECT status, version FROM error_actions WHERE environment = ? AND item_key = ?')
    .bind(environment, a.key)
    .first<{ status: NeedsActionStatus; version: string | null }>();
  // An update older than the item's version arrived late (queue retries): the item keeps the newer state
  if (a.version && before?.version && a.version < before.version) return false;
  const result = await prepareActionItem(db, gid, environment, e, nowIso, trustedRetry).run();
  if (!((result.meta as { changes?: number } | undefined)?.changes ?? 0)) return false;
  return !before || before.status === 'resolved' || before.status === 'dismissed';
}

function prepareActionItem(db: D1Database, gid: string, environment: string, e: ErrorEventInput, nowIso: string, trustedRetry: boolean, dailyNotice = false): D1PreparedStatement {
  const a = e.action!;
  const retry = trustedRetry && a.retry ? JSON.stringify(a.retry) : null;
  const detail = e.message === a.title ? null : e.message;
  // The insert and the update both skip a report older than the newest resolve of the key, which is
  // recorded even when that resolve found no open item (error_action_versions). Checked in this one
  // statement, so a resolve can't slip in between the check and the write.
  return db
    .prepare(
      `INSERT INTO error_actions (id, group_id, environment, item_key, app, source, title, detail, item_type, item_id, item_url, retry_json, retry_label,
                                  status, occurrences, attempts, last_ref, created_at, updated_at, cause_key, version)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 'open', ?14, 0, ?15, ?16, ?17, ?18, ?19
       WHERE ?19 IS NULL OR NOT EXISTS (SELECT 1 FROM error_action_versions w WHERE w.environment = ?3 AND w.item_key = ?4 AND w.version > ?19)
       ON CONFLICT(environment, item_key) DO UPDATE SET
         group_id = excluded.group_id, title = excluded.title, detail = excluded.detail, cause_key = excluded.cause_key,
         item_type = COALESCE(excluded.item_type, item_type), item_id = COALESCE(excluded.item_id, item_id),
         item_url = COALESCE(excluded.item_url, item_url), retry_json = COALESCE(excluded.retry_json, retry_json),
         retry_label = COALESCE(excluded.retry_label, retry_label),
         status = 'open', resolved_at = NULL, occurrences = occurrences + excluded.occurrences,
         last_ref = excluded.last_ref, updated_at = excluded.updated_at, version = COALESCE(excluded.version, version)
       WHERE ?20 = 0 AND (excluded.version IS NULL OR error_actions.version IS NULL OR excluded.version >= error_actions.version)`,
    )
    .bind(
      id('act'), gid, environment, a.key, e.app, a.source, a.title, detail, a.itemType ?? null, a.itemId ?? null, a.itemUrl ?? null,
      retry, a.retryLabel ?? null, e.count ?? 1, e.ref, nowIso, nowIso, causeKeyFor(gid, detail), dailyNotice ? null : a.version ?? null, dailyNotice ? 1 : 0,
    );
}

/** Retire old creator-only caption actions and close groups composed entirely of those actions. */
export async function retireCaptionReviewActions(db: D1Database, now: Date): Promise<number> {
  const nowIso = now.toISOString();
  const keyPattern = `${RETIRED_CAPTION_REVIEW_PREFIX}*`;
  const [groups, items] = await db.batch([
    db.prepare(
      `UPDATE error_groups AS g
       SET status = 'resolved', resolved_at = ?, resolved_release = last_release, updated_at = ?,
           handled_at = ?, handled_by_id = NULL, handled_by_email = NULL
       WHERE g.app = 'processor' AND g.kind = 'action' AND g.status IN ('new', 'acknowledged')
         AND g.id IN (SELECT group_id FROM error_actions WHERE app = 'processor' AND item_key GLOB ?)
         AND NOT EXISTS (
           SELECT 1 FROM error_actions a WHERE a.group_id = g.id AND (a.app <> 'processor' OR a.item_key NOT GLOB ?)
         )`,
    ).bind(nowIso, nowIso, nowIso, keyPattern, keyPattern),
    db.prepare(
      `UPDATE error_actions SET status = 'resolved', resolved_at = ?, updated_at = ?
       WHERE app = 'processor' AND item_key GLOB ? AND status IN ('open', 'retrying')`,
    ).bind(nowIso, nowIso, keyPattern),
  ]);
  return ((groups?.meta as { changes?: number })?.changes ?? 0) + ((items?.meta as { changes?: number })?.changes ?? 0);
}

/**
 * Items a feature fixed itself (reported by key): resolved, with a timeline entry. A resolve with a
 * version older than the item's (it arrived after a newer report) changes nothing.
 */
export async function resolveActionItems(db: D1Database, environment: string, keys: ReadonlyArray<string | { key: string; version?: string }>, now: Date, by = 'reporter'): Promise<number> {
  let n = 0;
  const nowIso = now.toISOString();
  for (const entry of keys.slice(0, 50)) {
    const key = typeof entry === 'string' ? entry : entry.key;
    const version = typeof entry === 'string' ? null : entry.version ?? null;
    // Older than the retention: as stale as a report of that age (isStaleActionVersion), so ignored
    if (isStaleActionVersion(version, now)) continue;
    const resolve = db
      .prepare(
        `UPDATE error_actions SET status = 'resolved', resolved_at = ?1, updated_at = ?1, version = COALESCE(?4, version)
         WHERE environment = ?2 AND item_key = ?3 AND status IN ('open', 'retrying')
           AND (?4 IS NULL OR version IS NULL OR version <= ?4)
         RETURNING group_id, title`,
      )
      .bind(nowIso, environment, key, version);
    // A versioned resolve leaves its version as the key's watermark whether or not it found an open
    // item, in the same transaction: a report older than it that arrives later can't reopen the item
    const [, updated] = version
      ? await db.batch<{ group_id: string; title: string }>([
          db
            .prepare(
              `INSERT INTO error_action_versions (environment, item_key, version, updated_at) VALUES (?1, ?2, ?3, ?4)
               ON CONFLICT(environment, item_key) DO UPDATE SET version = MAX(version, excluded.version), updated_at = excluded.updated_at`,
            )
            .bind(environment, key, version, nowIso),
          resolve,
        ])
      : [null, { results: (await resolve.all<{ group_id: string; title: string }>()).results }];
    const row = updated?.results?.[0];
    if (!row) continue;
    n += 1;
    await db
      .prepare("INSERT INTO error_group_activity (id, group_id, kind, to_status, body, actor_id, created_at) VALUES (?, ?, 'item', 'resolved', ?, ?, ?)")
      .bind(id('ega'), row.group_id, `${row.title} (${key}) resolved`, by, nowIso)
      .run();
  }
  return n;
}

export async function listGroupActions(db: D1Database, groupId: string, includeClosed = true, limit = 100): Promise<ErrorActionRow[]> {
  const rows = await db
    .prepare(
      `SELECT * FROM error_actions WHERE group_id = ? ${includeClosed ? '' : "AND status IN ('open', 'retrying')"}
       ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'retrying' THEN 1 ELSE 2 END, updated_at DESC LIMIT ?`,
    )
    .bind(groupId, limit)
    .all<ErrorActionRow>();
  return rows.results ?? [];
}

export async function getActionItem(db: D1Database, actionId: string, childSafety = true): Promise<ErrorActionRow | null> {
  const item = await db.prepare('SELECT * FROM error_actions WHERE id = ?').bind(actionId).first<ErrorActionRow>();
  return item && !childSafety && isChildSafetyErrorKey(item.item_key) ? null : item;
}

/** Records a retry attempt (or a dismissal) on an item and in the group's activity log. */
export async function recordActionAttempt(
  db: D1Database,
  item: ErrorActionRow,
  outcome: { status: NeedsActionStatus; result: string },
  actor: Actor,
  now: Date,
  kind: 'retry' | 'item' = 'retry',
): Promise<void> {
  const nowIso = now.toISOString();
  await db.batch([
    db
      .prepare(
        `UPDATE error_actions SET status = ?, attempts = attempts + ?, last_attempt_at = ?, last_attempt_result = ?, last_attempt_by = ?, updated_at = ?,
           resolved_at = CASE WHEN ? IN ('resolved', 'dismissed') THEN ? ELSE NULL END
         WHERE id = ?`,
      )
      .bind(outcome.status, kind === 'retry' ? 1 : 0, nowIso, outcome.result.slice(0, 500), actor.email || actor.id, nowIso, outcome.status, nowIso, item.id),
    db
      .prepare('INSERT INTO error_group_activity (id, group_id, kind, to_status, body, actor_id, actor_email, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id('ega'), item.group_id, kind, outcome.status, `${item.title} (${item.item_key}): ${outcome.result}`.slice(0, 1000), actor.id, actor.email, nowIso),
  ]);
}

/** SQL for openActionCount; exported so tests verify the live query plan against idx_error_actions_child_safety. */
export function openActionCountSql(childSafety = true): string {
  return `SELECT COALESCE(SUM(a.cnt), 0) AS n
       FROM (SELECT group_id, COUNT(*) AS cnt FROM error_actions WHERE status IN ('open', 'retrying') GROUP BY group_id) a
       JOIN error_groups g ON g.id = a.group_id
       WHERE g.test = 0${childSafety ? '' : ` AND ${NOT_CHILD_SAFETY}`}`;
}

/** Open needs-action items (nav badge). Groups by group_id first so error_groups and NOT_CHILD_SAFETY run once per group. */
export async function openActionCount(db: D1Database, childSafety = true): Promise<number> {
  const row = await db.prepare(openActionCountSql(childSafety)).first<{ n: number }>();
  return row?.n ?? 0;
}

// ---------------------------------------------------------------------------
// Needs action by cause (#2198)
// ---------------------------------------------------------------------------

const OPEN_ITEM = "status IN ('open', 'retrying')";

/** SQL for openCauseCount: causes (group + cause key) with open items, and those items. */
export function openCauseCountSql(childSafety = true): string {
  return `SELECT COUNT(*) AS causes, COALESCE(SUM(a.cnt), 0) AS items
       FROM (SELECT group_id, cause_key, COUNT(*) AS cnt FROM error_actions WHERE ${OPEN_ITEM} GROUP BY group_id, cause_key) a
       JOIN error_groups g ON g.id = a.group_id
       WHERE g.test = 0${childSafety ? '' : ` AND ${NOT_CHILD_SAFETY}`}`;
}

/** Causes that need an admin (the Needs action badge) and the open items under them. */
export async function openCauseCount(db: D1Database, childSafety = true): Promise<{ causes: number; items: number }> {
  const row = await db.prepare(openCauseCountSql(childSafety)).first<{ causes: number; items: number }>();
  return { causes: Number(row?.causes ?? 0), items: Number(row?.items ?? 0) };
}

export interface NeedsActionCause {
  group_id: string;
  /** null: items the sweep has not given a cause yet (one bucket per group) */
  cause_key: string | null;
  app: string;
  environment: string;
  /** The group's title (the reporter's title of the items) */
  title: string;
  culprit: string | null;
  group_status: ErrorStatus;
  test: number;
  /** The newest failure reason of the cause */
  reason: string | null;
  source: string;
  items: number;
  retrying: number;
  retryable: number;
  occurrences: number;
  first_seen: string;
  last_seen: string;
  /** The current attempt: the newest Retry result in the cause (history is the group's activity) */
  last_attempt_at: string | null;
  last_attempt_result: string | null;
  /** The newest open items (the expandable list; the group page pages through all of them) */
  preview: ErrorActionRow[];
}

export interface NeedsActionCauseFilters {
  app?: string;
  environment?: string;
  /** UTC days (YYYY-MM-DD): causes with items seen in the range */
  from?: string;
  to?: string;
  q?: string;
  includeTest?: boolean;
  childSafety?: boolean;
  limit: number;
  offset: number;
}

/** Items of a cause, newest first, shown under it on the Needs action tab. */
export const CAUSE_PREVIEW_ITEMS = 5;

function causeWhere(f: Pick<NeedsActionCauseFilters, 'app' | 'environment' | 'from' | 'to' | 'q' | 'includeTest' | 'childSafety'>): { sql: string; args: unknown[] } {
  const where: string[] = [];
  const args: unknown[] = [];
  if (f.from) {
    where.push('c.last_seen >= ?');
    args.push(`${f.from}T00:00:00.000Z`);
  }
  if (f.to) {
    where.push('c.first_seen <= ?');
    args.push(`${f.to}T23:59:59.999Z`);
  }
  if (f.app) {
    where.push('g.app = ?');
    args.push(f.app);
  }
  if (f.environment) {
    where.push('g.environment = ?');
    args.push(f.environment);
  }
  if (!f.includeTest) where.push('g.test = 0');
  if (!f.childSafety) where.push(NOT_CHILD_SAFETY);
  if (f.q) {
    const search = errorSearchCondition(f.q, true);
    where.push(search.sql);
    args.push(...search.args);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

const CAUSES_CTE = `WITH c AS (
    SELECT group_id, cause_key, COUNT(*) AS items, SUM(status = 'retrying') AS retrying, SUM(retry_json IS NOT NULL) AS retryable,
           SUM(occurrences) AS occurrences, MIN(created_at) AS first_seen, MAX(updated_at) AS last_seen, MAX(last_attempt_at) AS last_attempt_at
    FROM error_actions WHERE ${OPEN_ITEM} GROUP BY group_id, cause_key
  )`;

/**
 * The Needs action tab: one row per cause with open items, newest first, with its count, first and
 * last seen, the current Retry result and its newest items.
 */
export async function listNeedsActionCauses(db: D1Database, f: NeedsActionCauseFilters): Promise<{ causes: NeedsActionCause[]; total: number; items: number }> {
  const w = causeWhere(f);
  const totals = await db
    .prepare(`${CAUSES_CTE} SELECT COUNT(*) AS n, COALESCE(SUM(c.items), 0) AS items FROM c JOIN error_groups g ON g.id = c.group_id ${w.sql}`)
    .bind(...w.args)
    .first<{ n: number; items: number }>();
  const rows = await db
    .prepare(
      `${CAUSES_CTE}
       SELECT c.*, g.app, g.environment, g.message AS title, g.culprit, g.status AS group_status, g.test,
         (SELECT d.detail FROM error_actions d WHERE d.group_id = c.group_id AND d.cause_key IS c.cause_key AND d.${OPEN_ITEM} ORDER BY d.updated_at DESC LIMIT 1) AS reason,
         (SELECT d.source FROM error_actions d WHERE d.group_id = c.group_id AND d.cause_key IS c.cause_key AND d.${OPEN_ITEM} ORDER BY d.updated_at DESC LIMIT 1) AS source,
         (SELECT d.last_attempt_result FROM error_actions d WHERE d.group_id = c.group_id AND d.cause_key IS c.cause_key AND d.${OPEN_ITEM} AND d.last_attempt_at IS NOT NULL ORDER BY d.last_attempt_at DESC LIMIT 1) AS last_attempt_result
       FROM c JOIN error_groups g ON g.id = c.group_id ${w.sql}
       ORDER BY c.last_seen DESC, c.group_id, c.cause_key LIMIT ? OFFSET ?`,
    )
    .bind(...w.args, f.limit, f.offset)
    .all<Omit<NeedsActionCause, 'preview'>>();
  const causes = (rows.results ?? []).map((r) => ({ ...r, items: Number(r.items), retrying: Number(r.retrying), retryable: Number(r.retryable), occurrences: Number(r.occurrences), preview: [] as ErrorActionRow[] }));
  if (causes.length) {
    const groups = [...new Set(causes.map((c) => c.group_id))];
    const items = await db
      .prepare(
        `SELECT * FROM (
           SELECT a.*, ROW_NUMBER() OVER (PARTITION BY a.group_id, a.cause_key ORDER BY a.updated_at DESC, a.id) AS rn
           FROM error_actions a WHERE a.${OPEN_ITEM} AND a.group_id IN (${groups.map(() => '?').join(', ')})
         ) WHERE rn <= ? ORDER BY updated_at DESC`,
      )
      .bind(...groups, CAUSE_PREVIEW_ITEMS)
      .all<ErrorActionRow & { rn: number }>();
    for (const row of items.results ?? []) {
      const item: ErrorActionRow & { rn?: number } = { ...row };
      delete item.rn;
      causes.find((c) => c.group_id === item.group_id && (c.cause_key ?? null) === (item.cause_key ?? null))?.preview.push(item);
    }
  }
  return { causes, total: Number(totals?.n ?? 0), items: Number(totals?.items ?? 0) };
}

/** The causes of one group with open items (the group page's "Needs action" summary). */
export async function listGroupCauses(db: D1Database, groupId: string): Promise<Omit<NeedsActionCause, 'preview' | 'app' | 'environment' | 'title' | 'culprit' | 'group_status' | 'test'>[]> {
  const rows = await db
    .prepare(
      `${CAUSES_CTE}
       SELECT c.*,
         (SELECT d.detail FROM error_actions d WHERE d.group_id = c.group_id AND d.cause_key IS c.cause_key AND d.${OPEN_ITEM} ORDER BY d.updated_at DESC LIMIT 1) AS reason,
         (SELECT d.source FROM error_actions d WHERE d.group_id = c.group_id AND d.cause_key IS c.cause_key AND d.${OPEN_ITEM} ORDER BY d.updated_at DESC LIMIT 1) AS source,
         (SELECT d.last_attempt_result FROM error_actions d WHERE d.group_id = c.group_id AND d.cause_key IS c.cause_key AND d.${OPEN_ITEM} AND d.last_attempt_at IS NOT NULL ORDER BY d.last_attempt_at DESC LIMIT 1) AS last_attempt_result
       FROM c WHERE c.group_id = ? ORDER BY c.items DESC, c.last_seen DESC LIMIT 50`,
    )
    .bind(groupId)
    .all<Omit<NeedsActionCause, 'preview' | 'app' | 'environment' | 'title' | 'culprit' | 'group_status' | 'test'>>();
  return (rows.results ?? []).map((r) => ({ ...r, items: Number(r.items), retrying: Number(r.retrying), retryable: Number(r.retryable), occurrences: Number(r.occurrences) }));
}

/**
 * A page of a group's items: open first, newest first; only one cause's when `cause` is given
 * (null: the items without a cause yet). Closed items stay listed after the open ones.
 */
export async function listGroupItemsPage(
  db: D1Database,
  groupId: string,
  opts: { cause?: string | null; limit: number; offset: number },
): Promise<{ items: ErrorActionRow[]; total: number }> {
  const byCause = opts.cause !== undefined;
  const filter = `group_id = ?${byCause ? ' AND cause_key IS ?' : ''}`;
  const args: unknown[] = byCause ? [groupId, opts.cause] : [groupId];
  const [total, rows] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS n FROM error_actions WHERE ${filter}`).bind(...args),
    db
      .prepare(`SELECT * FROM error_actions WHERE ${filter} ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'retrying' THEN 1 ELSE 2 END, updated_at DESC, id LIMIT ? OFFSET ?`)
      .bind(...args, opts.limit, opts.offset),
  ]);
  return {
    items: ((rows as { results?: ErrorActionRow[] }).results ?? []),
    total: Number(((total as { results?: { n: number }[] }).results ?? [])[0]?.n ?? 0),
  };
}

/**
 * Gives rows written before migration 0059 their cause (open ones first, at most `limit` per call).
 * Idempotent: the cause is a pure function of the group and the reason.
 */
export async function backfillCauseKeys(db: D1Database, limit = 500, groupId?: string): Promise<number> {
  const rows = await db
    .prepare(`SELECT id, group_id, detail FROM error_actions WHERE cause_key IS NULL${groupId ? ' AND group_id = ?' : ''} ORDER BY CASE WHEN ${OPEN_ITEM} THEN 0 ELSE 1 END LIMIT ?`)
    .bind(...(groupId ? [groupId] : []), limit)
    .all<{ id: string; group_id: string; detail: string | null }>();
  const list = rows.results ?? [];
  for (let i = 0; i < list.length; i += 50) {
    await db.batch(list.slice(i, i + 50).map((r) => db.prepare('UPDATE error_actions SET cause_key = ? WHERE id = ? AND cause_key IS NULL').bind(causeKeyFor(r.group_id, r.detail), r.id)));
  }
  return list.length;
}

/**
 * Closes every open item of a cause (Dismiss all, or resolved by the admin), with one timeline entry.
 * Returns how many items it closed.
 */
export async function setCauseStatus(db: D1Database, groupId: string, cause: string | null, status: 'resolved' | 'dismissed', actor: Actor, now: Date): Promise<number> {
  const nowIso = now.toISOString();
  const r = await db
    .prepare(
      `UPDATE error_actions SET status = ?, resolved_at = ?, updated_at = ?, last_attempt_result = ?, last_attempt_by = ?
       WHERE group_id = ? AND cause_key IS ? AND ${OPEN_ITEM}`,
    )
    .bind(status, nowIso, nowIso, `Marked ${status} with its cause`, actor.email || actor.id, groupId, cause)
    .run();
  const n = (r.meta as { changes?: number } | undefined)?.changes ?? 0;
  if (n > 0) {
    await db
      .prepare('INSERT INTO error_group_activity (id, group_id, kind, to_status, body, actor_id, actor_email, created_at) VALUES (?, ?, \'item\', ?, ?, ?, ?, ?)')
      .bind(id('ega'), groupId, status, `${n} item${n === 1 ? '' : 's'} of one cause marked ${status}`, actor.id, actor.email, nowIso)
      .run();
  }
  return n;
}

/** Open items of a cause that have a Retry (Retry all reads their specs to check the admin's permissions). */
export async function retryableCauseItems(db: D1Database, groupId: string, cause: string | null, limit = 2000): Promise<Pick<ErrorActionRow, 'id' | 'retry_json'>[]> {
  const rows = await db
    .prepare("SELECT id, retry_json FROM error_actions WHERE group_id = ? AND cause_key IS ? AND status = 'open' AND retry_json IS NOT NULL LIMIT ?")
    .bind(groupId, cause, limit)
    .all<Pick<ErrorActionRow, 'id' | 'retry_json'>>();
  return rows.results ?? [];
}

/** Marks items as queued for Retry all run `runId` (status retrying); only that run picks them up. */
export async function markItemsRetrying(db: D1Database, ids: string[], actor: Actor, now: Date, runId: string): Promise<number> {
  const nowIso = now.toISOString();
  let n = 0;
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    const r = await db
      .prepare(
        `UPDATE error_actions SET status = 'retrying', retry_run = ?, last_attempt_result = 'Queued by Retry all', last_attempt_by = ?, updated_at = ?
         WHERE status = 'open' AND id IN (${part.map(() => '?').join(', ')})`,
      )
      .bind(runId, actor.email || actor.id, nowIso, ...part)
      .run();
    n += (r.meta as { changes?: number } | undefined)?.changes ?? 0;
  }
  return n;
}

/**
 * The next items of a Retry all run: the ones it queued when it started (never items that joined
 * the cause later) that were not attempted since.
 */
export async function nextRetryingItems(db: D1Database, runId: string, startedAt: string, limit: number): Promise<ErrorActionRow[]> {
  const rows = await db
    .prepare(
      `SELECT * FROM error_actions WHERE retry_run = ? AND status = 'retrying'
         AND (last_attempt_at IS NULL OR last_attempt_at < ?) ORDER BY created_at, id LIMIT ?`,
    )
    .bind(runId, startedAt, limit)
    .all<ErrorActionRow>();
  return rows.results ?? [];
}

/** Items a run left queued (it gave up): open again with why, so the cause shows them and its Retry. */
export async function releaseRetryingItems(db: D1Database, runId: string, result: string, now: Date): Promise<number> {
  const nowIso = now.toISOString();
  const r = await db
    .prepare(`UPDATE error_actions SET status = 'open', last_attempt_result = ?, updated_at = ? WHERE retry_run = ? AND status = 'retrying'`)
    .bind(result.slice(0, 500), nowIso, runId)
    .run();
  return (r.meta as { changes?: number } | undefined)?.changes ?? 0;
}

/**
 * Closes items whose underlying work the sweep proved done or superseded (errors-sweep.ts), each
 * with its reason, and one timeline line per group. Only items still open are touched.
 */
export async function closeItemsBySweep(db: D1Database, closures: { id: string; status: 'resolved' | 'dismissed'; reason: string }[], now: Date): Promise<number> {
  const nowIso = now.toISOString();
  const perGroup = new Map<string, number>();
  for (let i = 0; i < closures.length; i += 50) {
    const part = closures.slice(i, i + 50);
    const results = await db.batch(
      part.map((c) =>
        db
          .prepare(
            `UPDATE error_actions SET status = ?, resolved_at = ?, updated_at = ?, last_attempt_result = ?, last_attempt_by = 'auto'
             WHERE id = ? AND ${OPEN_ITEM} RETURNING group_id`,
          )
          .bind(c.status, nowIso, nowIso, c.reason.slice(0, 500), c.id),
      ),
    );
    for (const r of results) {
      const gid = ((r as { results?: { group_id: string }[] }).results ?? [])[0]?.group_id;
      if (gid) perGroup.set(gid, (perGroup.get(gid) ?? 0) + 1);
    }
  }
  const groups = [...perGroup];
  for (let i = 0; i < groups.length; i += 50) {
    await db.batch(
      groups.slice(i, i + 50).map(([gid, n]) =>
        db
          .prepare("INSERT INTO error_group_activity (id, group_id, kind, to_status, body, actor_id, created_at) VALUES (?, ?, 'item', 'resolved', ?, 'auto', ?)")
          .bind(id('ega'), gid, `${n} item${n === 1 ? '' : 's'} closed: the work is done or was superseded`, nowIso),
      ),
    );
  }
  return groups.reduce((a, [, n]) => a + n, 0);
}

/** Queue items Retry all left in retrying for longer than this go back to open (the run died). */
export const STUCK_RETRY_HOURS = 6;

export async function releaseStuckRetries(db: D1Database, now: Date): Promise<number> {
  const nowIso = now.toISOString();
  const r = await db
    .prepare(`UPDATE error_actions SET status = 'open', last_attempt_result = 'Retry did not finish; try again', updated_at = ? WHERE status = 'retrying' AND updated_at < ?`)
    .bind(nowIso, new Date(now.getTime() - STUCK_RETRY_HOURS * 3600_000).toISOString())
    .run();
  return (r.meta as { changes?: number } | undefined)?.changes ?? 0;
}

/** Days without an event after which a group counts as quiet (the badges leave it out). */
export const QUIET_DAYS = 7;

/**
 * Resolves groups that went quiet after a release (#2198): still new or acknowledged, no open item,
 * no event for QUIET_DAYS, last seen in a known release, and a newer release of the same app has
 * been live in that environment since its last event without it recurring. Resolution remembers
 * the release it was last seen in, so an event in any newer release reopens it (ingest), as when
 * an admin resolves it. Groups without a release stay "quiet" instead (never auto-resolved: ingest
 * could not reopen them).
 */
export async function autoResolveQuietGroups(db: D1Database, now: Date, days = QUIET_DAYS, limit = 500): Promise<number> {
  const nowIso = now.toISOString();
  const cutoff = new Date(now.getTime() - days * 86400_000).toISOString();
  const rows = await db
    .prepare(
      `SELECT g.id, g.status, g.last_release,
         (SELECT r.release FROM error_releases r WHERE r.environment = g.environment AND r.app = g.app AND r.first_seen > g.last_seen ORDER BY r.first_seen LIMIT 1) AS newer
       FROM error_groups g
       WHERE g.status IN ('new', 'acknowledged') AND g.test = 0 AND g.last_seen < ? AND g.last_release IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM error_actions a WHERE a.group_id = g.id AND a.${OPEN_ITEM})
         AND EXISTS (SELECT 1 FROM error_releases r WHERE r.environment = g.environment AND r.app = g.app AND r.first_seen > g.last_seen)
       LIMIT ?`,
    )
    .bind(cutoff, limit)
    .all<{ id: string; status: ErrorStatus; last_release: string; newer: string }>();
  const list = rows.results ?? [];
  for (let i = 0; i < list.length; i += 25) {
    await db.batch(
      list.slice(i, i + 25).flatMap((g) => [
        db
          .prepare(
            `UPDATE error_groups SET status = 'resolved', resolved_at = ?, resolved_release = last_release, handled_at = ?, handled_by_id = NULL, handled_by_email = NULL, updated_at = ?
             WHERE id = ? AND status IN ('new', 'acknowledged')`,
          )
          .bind(nowIso, nowIso, nowIso, g.id),
        db
          .prepare("INSERT INTO error_group_activity (id, group_id, kind, from_status, to_status, body, actor_id, created_at) VALUES (?, ?, 'status', ?, 'resolved', ?, 'auto', ?)")
          .bind(id('ega'), g.id, g.status, `Resolved automatically: no events for ${days} days, and release ${g.newer} ran since without it. Reopens if it recurs in a newer release than ${g.last_release}.`, nowIso),
      ]),
    );
  }
  return list.length;
}

/** This hour has at least 50 occurrences and 10× the hourly average of the previous 24 hours. */
export async function isSpiking(db: D1Database, groupId: string, hour: string): Promise<boolean> {
  const since = hourOf(new Date(Date.parse(`${hour}:00:00Z`) - 24 * 3600_000));
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN hour = ? THEN occurrences END), 0) AS current,
              COALESCE(SUM(CASE WHEN hour < ? AND hour >= ? THEN occurrences END), 0) AS previous
       FROM error_hourly WHERE group_id = ? AND hour >= ?`,
    )
    .bind(hour, hour, since, groupId, since)
    .first<{ current: number; previous: number }>();
  if (!row) return false;
  return row.current >= 50 && row.current >= 10 * (row.previous / 24);
}

function formatSymbolicated(e: ErrorEventInput, frames: StackFrame[]): string {
  return [`${e.name || 'Error'}: ${e.message}`, ...frames.map((f) => `    at ${f.fn} (${f.file}${f.line ? `:${f.line}` : ''}${f.column ? `:${f.column}` : ''})`)].join('\n').slice(0, 8000);
}

// ---------------------------------------------------------------------------
// Admin reads and actions
// ---------------------------------------------------------------------------

export const ERROR_SORTS = ['last_seen', 'count', 'users', 'first_seen'] as const;
export type ErrorSort = (typeof ERROR_SORTS)[number];

/** SQL: the group (alias g) is not one of the child safety and CSAM cases' groups, which only super admins see. */
export const NOT_CHILD_SAFETY = "NOT EXISTS (SELECT 1 FROM error_actions cs WHERE cs.group_id = g.id AND (cs.item_key GLOB 'child-safety-*' OR cs.item_key GLOB 'csam[-:]*'))";

export interface ErrorGroupFilters {
  app?: string;
  environment?: string;
  release?: string;
  status?: ErrorStatus;
  /** UTC days (YYYY-MM-DD): groups seen in the range */
  from?: string;
  to?: string;
  q?: string;
  assignee?: 'me' | 'unassigned';
  viewerId?: string;
  includeTest?: boolean;
  sort?: ErrorSort;
  /** Only groups with open needs-action items */
  needsAction?: boolean;
  /** Child safety groups too: super admins only */
  childSafety?: boolean;
  /** Only groups with a sample from this client surface (request origin, migration 0040) */
  origin?: string;
  limit: number;
  offset: number;
}

const SORT_SQL: Record<ErrorSort, string> = {
  last_seen: 'g.last_seen DESC',
  count: 'g.occurrences DESC, g.last_seen DESC',
  users: 'g.users DESC, g.last_seen DESC',
  first_seen: 'g.first_seen DESC',
};

/** LIKE pattern with the wildcard characters escaped, within D1's pattern limit. */
export function likePattern(q: string): string {
  return containsPattern(q);
}

/**
 * Search on error groups (alias g): message, culprit, route, error name, group
 * id, a reference ERR-XXXX-XXXX and a request id. With `withApp`, the app name
 * too (the queue's search box; the list has an app filter instead).
 */
export function errorSearchCondition(q: string, withApp = false): { sql: string; args: unknown[] } {
  const term = q.trim();
  const ref = /^ERR-[0-9A-Z]{4}-[0-9A-Z]{4}$/i.test(term) ? term.toUpperCase() : null;
  const p = likePattern(q);
  return {
    sql: `(g.message LIKE ? ESCAPE '\\' OR g.culprit LIKE ? ESCAPE '\\' OR g.route LIKE ? ESCAPE '\\' OR g.name LIKE ? ESCAPE '\\' OR g.id = ?${withApp ? " OR g.app LIKE ? ESCAPE '\\'" : ''}${ref ? ' OR g.id IN (SELECT group_id FROM error_refs WHERE ref = ?)' : ''}
        OR g.id IN (SELECT group_id FROM error_events WHERE request_id = ?))`,
    args: [p, p, p, p, term, ...(withApp ? [p] : []), ...(ref ? [ref] : []), term],
  };
}

export interface ErrorGroupListItem extends ErrorGroupRow {
  /** Open needs-action items in the group */
  open_actions: number;
  /** Occurrences per UTC day, oldest first, for the sparkline */
  daily: number[];
}

/** Days of the sparkline on the list. */
export const SPARK_DAYS = 14;

export async function listErrorGroups(db: D1Database, f: ErrorGroupFilters, now = new Date()): Promise<{ groups: ErrorGroupListItem[]; total: number }> {
  const where: string[] = [];
  const args: unknown[] = [];
  if (f.app) {
    where.push('g.app = ?');
    args.push(f.app);
  }
  if (f.environment) {
    where.push('g.environment = ?');
    args.push(f.environment);
  }
  if (f.status) {
    where.push('g.status = ?');
    args.push(f.status);
  }
  if (f.release) {
    where.push('EXISTS (SELECT 1 FROM error_group_releases r WHERE r.group_id = g.id AND r.release = ?)');
    args.push(f.release);
  }
  if (f.from) {
    where.push('g.last_seen >= ?');
    args.push(`${f.from}T00:00:00.000Z`);
  }
  if (f.to) {
    where.push('g.first_seen <= ?');
    args.push(`${f.to}T23:59:59.999Z`);
  }
  if (f.assignee === 'me' && f.viewerId) {
    where.push('g.assignee_id = ?');
    args.push(f.viewerId);
  } else if (f.assignee === 'unassigned') where.push('g.assignee_id IS NULL');
  if (!f.includeTest) where.push('g.test = 0');
  if (!f.childSafety) where.push(NOT_CHILD_SAFETY);
  if (f.needsAction) where.push("EXISTS (SELECT 1 FROM error_actions a WHERE a.group_id = g.id AND a.status IN ('open', 'retrying'))");
  if (f.origin) {
    // A group's samples are bounded (ERROR_SAMPLE_LIMITS.maxPerGroup) and read by idx_error_events_group
    where.push('EXISTS (SELECT 1 FROM error_events e WHERE e.group_id = g.id AND e.origin_surface = ?)');
    args.push(f.origin);
  }
  if (f.q) {
    const search = errorSearchCondition(f.q);
    where.push(search.sql);
    args.push(...search.args);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = await db.prepare(`SELECT COUNT(*) AS n FROM error_groups g ${clause}`).bind(...args).first<{ n: number }>();
  const rows = await db
    .prepare(`SELECT g.*, (SELECT COUNT(*) FROM error_actions a WHERE a.group_id = g.id AND a.status IN ('open', 'retrying')) AS open_actions FROM error_groups g ${clause} ORDER BY ${SORT_SQL[f.sort ?? 'last_seen']} LIMIT ? OFFSET ?`)
    .bind(...args, f.limit, f.offset)
    .all<ErrorGroupRow & { open_actions: number }>();
  const groups = rows.results ?? [];
  const daily = await dailyCounts(db, groups.map((g) => g.id), SPARK_DAYS, now);
  return { groups: groups.map((g) => ({ ...g, daily: daily.get(g.id) ?? new Array(SPARK_DAYS).fill(0) })), total: total?.n ?? 0 };
}

/** Occurrences per UTC day for the last `days` days (oldest first), per group. */
export async function dailyCounts(db: D1Database, groupIds: string[], days: number, now = new Date()): Promise<Map<string, number[]>> {
  const result = new Map<string, number[]>();
  if (groupIds.length === 0) return result;
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)));
  const dayKeys = Array.from({ length: days }, (_, i) => new Date(start.getTime() + i * 86400_000).toISOString().slice(0, 10));
  const placeholders = groupIds.map(() => '?').join(', ');
  const rows = await db
    .prepare(
      `SELECT group_id, substr(hour, 1, 10) AS day, SUM(occurrences) AS n FROM error_hourly
       WHERE group_id IN (${placeholders}) AND hour >= ? GROUP BY group_id, day`,
    )
    .bind(...groupIds, start.toISOString().slice(0, 13))
    .all<{ group_id: string; day: string; n: number }>();
  for (const gid of groupIds) result.set(gid, new Array(days).fill(0));
  for (const r of rows.results ?? []) {
    const i = dayKeys.indexOf(r.day);
    if (i >= 0) result.get(r.group_id)![i] = r.n;
  }
  return result;
}

/** Occurrences per UTC hour for the last `hours` hours (oldest first). */
export async function hourlyCounts(db: D1Database, groupId: string, hours: number, now = new Date()): Promise<{ hour: string; occurrences: number }[]> {
  const startMs = Date.parse(`${hourOf(now)}:00:00Z`) - (hours - 1) * 3600_000;
  const rows = await db
    .prepare('SELECT hour, occurrences FROM error_hourly WHERE group_id = ? AND hour >= ? ORDER BY hour')
    .bind(groupId, hourOf(new Date(startMs)))
    .all<{ hour: string; occurrences: number }>();
  const byHour = new Map((rows.results ?? []).map((r) => [r.hour, r.occurrences]));
  return Array.from({ length: hours }, (_, i) => {
    const h = hourOf(new Date(startMs + i * 3600_000));
    return { hour: h, occurrences: byHour.get(h) ?? 0 };
  });
}

/** `childSafety` false: null for the child safety groups too. */
/** True when the group holds child safety or CSAM case items (super admins only). */
export async function isChildSafetyGroup(db: D1Database, groupId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS hit FROM error_actions cs WHERE cs.group_id = ? AND (cs.item_key GLOB 'child-safety-*' OR cs.item_key GLOB 'csam[-:]*') LIMIT 1")
    .bind(groupId)
    .first<{ hit: number }>();
  return !!row;
}

export async function getErrorGroup(db: D1Database, groupId: string, childSafety = true): Promise<ErrorGroupRow | null> {
  return db.prepare(`SELECT g.* FROM error_groups g WHERE g.id = ?${childSafety ? '' : ` AND ${NOT_CHILD_SAFETY}`}`).bind(groupId).first<ErrorGroupRow>();
}

/** Samples of a group per client surface (request origin): the detail page's "Where it came from". */
export async function groupOrigins(db: D1Database, groupId: string): Promise<{ surface: string; samples: number }[]> {
  const rows = await db
    .prepare('SELECT origin_surface AS surface, COUNT(*) AS samples FROM error_events WHERE group_id = ? AND origin_surface IS NOT NULL GROUP BY origin_surface ORDER BY samples DESC LIMIT 20')
    .bind(groupId)
    .all<{ surface: string; samples: number }>();
  return (rows.results ?? []).map((r) => ({ surface: r.surface, samples: Number(r.samples) }));
}

export async function listGroupEvents(db: D1Database, groupId: string, limit = 20): Promise<ErrorEventRow[]> {
  const rows = await db
    .prepare(
      `SELECT e.*, d.size_bytes AS diagnostic_size_bytes, d.entry_count AS diagnostic_entry_count
       FROM error_events e
       JOIN error_groups g ON g.id = e.group_id
       LEFT JOIN error_diagnostics d
         ON d.ref = e.ref
        AND d.app = g.app
        AND (e.user_id IS NULL OR d.user_id IS NULL OR d.user_id = e.user_id)
       WHERE e.group_id = ?
       ORDER BY e.occurred_at DESC
       LIMIT ?`,
    )
    .bind(groupId, limit)
    .all<ErrorEventRow>();
  return rows.results ?? [];
}

export async function listGroupReleases(db: D1Database, groupId: string): Promise<{ release: string; occurrences: number; first_seen: string; last_seen: string }[]> {
  const rows = await db
    .prepare('SELECT release, occurrences, first_seen, last_seen FROM error_group_releases WHERE group_id = ? ORDER BY last_seen DESC LIMIT 50')
    .bind(groupId)
    .all<{ release: string; occurrences: number; first_seen: string; last_seen: string }>();
  return rows.results ?? [];
}

export async function listGroupActivity(db: D1Database, groupId: string): Promise<ErrorActivityRow[]> {
  const rows = await db.prepare('SELECT * FROM error_group_activity WHERE group_id = ? ORDER BY created_at, rowid LIMIT 500').bind(groupId).all<ErrorActivityRow>();
  return rows.results ?? [];
}

/** Group and event of a reference a user quoted. */
export async function findByRef(db: D1Database, ref: string, childSafety = true): Promise<{ group_id: string; event_id: string | null } | null> {
  const hit = await db.prepare('SELECT group_id, event_id FROM error_refs WHERE ref = ?').bind(ref).first<{ group_id: string; event_id: string | null }>();
  return hit && !childSafety && !(await getErrorGroup(db, hit.group_id, false)) ? null : hit;
}

export interface ErrorCountsResult extends Record<ErrorStatus, number> {
  /** New groups with an event in the last QUIET_DAYS days (the "All errors" badge) */
  newRecent: number;
  /** Of those, the ones without open needs-action items (their causes are counted instead) */
  newRecentWithoutItems: number;
  /** New groups quiet for QUIET_DAYS or more (shown, never counted in a badge) */
  quiet: number;
}

/**
 * Group counts per status, plus the badge numbers (#2198): new groups count only while they have
 * events (QUIET_DAYS); a quiet group stays listed as "quiet" until it is resolved, automatically
 * (autoResolveQuietGroups) or by an admin.
 */
export async function errorCounts(db: D1Database, childSafety = true, now = new Date()): Promise<ErrorCountsResult> {
  const cutoff = new Date(now.getTime() - QUIET_DAYS * 86400_000).toISOString();
  const rows = await db
    .prepare(
      `SELECT g.status, COUNT(*) AS n,
         SUM(g.status = 'new' AND g.last_seen >= ?) AS recent,
         SUM(g.status = 'new' AND g.last_seen >= ? AND NOT EXISTS (SELECT 1 FROM error_actions a WHERE a.group_id = g.id AND a.${OPEN_ITEM})) AS recent_plain
       FROM error_groups g WHERE g.test = 0${childSafety ? '' : ` AND ${NOT_CHILD_SAFETY}`} GROUP BY g.status`,
    )
    .bind(cutoff, cutoff)
    .all<{ status: ErrorStatus; n: number; recent: number | null; recent_plain: number | null }>();
  const counts: ErrorCountsResult = { new: 0, acknowledged: 0, resolved: 0, ignored: 0, newRecent: 0, newRecentWithoutItems: 0, quiet: 0 };
  for (const r of rows.results ?? []) {
    counts[r.status] = Number(r.n);
    if (r.status === 'new') {
      counts.newRecent = Number(r.recent ?? 0);
      counts.newRecentWithoutItems = Number(r.recent_plain ?? 0);
      counts.quiet = counts.new - counts.newRecent;
    }
  }
  return counts;
}

/** Values for the filter menus. */
export async function errorFacets(db: D1Database): Promise<{ apps: string[]; environments: string[]; releases: string[] }> {
  const [apps, envs, releases] = await db.batch([
    db.prepare('SELECT DISTINCT app AS v FROM error_groups ORDER BY app'),
    db.prepare('SELECT DISTINCT environment AS v FROM error_groups ORDER BY environment'),
    db.prepare('SELECT release AS v FROM error_releases GROUP BY release ORDER BY MAX(first_seen) DESC LIMIT 50'),
  ]);
  const values = (r: unknown) => ((r as { results?: { v: string }[] }).results ?? []).map((x) => x.v);
  return { apps: values(apps), environments: values(envs), releases: values(releases) };
}

export interface Actor {
  id: string;
  email: string | null;
}

/**
 * Status change, recorded in the activity log. Resolving remembers the
 * newest release the group was seen in, so a recurrence in a later release
 * reopens it. Returns false when the group does not exist.
 */
export async function setErrorStatus(db: D1Database, groupId: string, status: ErrorStatus, actor: Actor, now: Date): Promise<boolean> {
  const group = await getErrorGroup(db, groupId);
  if (!group) return false;
  if (group.status === status) return true;
  const nowIso = now.toISOString();
  await db.batch([
    status === 'resolved'
      ? db.prepare('UPDATE error_groups SET status = ?, resolved_at = ?, resolved_release = last_release, updated_at = ? WHERE id = ?').bind(status, nowIso, nowIso, groupId)
      : db.prepare('UPDATE error_groups SET status = ?, resolved_at = NULL, resolved_release = NULL, updated_at = ? WHERE id = ?').bind(status, nowIso, groupId),
    // Resolved and ignored groups are on the History tab with who did it (docs/admin/QUEUES.md)
    ...(status === 'resolved' || status === 'ignored'
      ? [
          db.prepare('UPDATE error_groups SET handled_by_id = ?, handled_by_email = ?, handled_at = ? WHERE id = ?').bind(actor.id, actor.email, nowIso, groupId),
          // Its open items close with it (#2198): resolved with a resolved group, dismissed with an ignored one.
          // An item that fails again reopens itself and the group (ingest)
          db
            .prepare(`UPDATE error_actions SET status = ?, resolved_at = ?, updated_at = ?, last_attempt_result = ?, last_attempt_by = ? WHERE group_id = ? AND ${OPEN_ITEM}`)
            .bind(status === 'resolved' ? 'resolved' : 'dismissed', nowIso, nowIso, `Group ${status}`, actor.email || actor.id, groupId),
        ]
      : []),
    db
      .prepare("INSERT INTO error_group_activity (id, group_id, kind, from_status, to_status, actor_id, actor_email, created_at) VALUES (?, ?, 'status', ?, ?, ?, ?, ?)")
      .bind(id('ega'), groupId, group.status, status, actor.id, actor.email, nowIso),
  ]);
  return true;
}

/** Assigns the group to the actor (null unassigns), recorded in the activity log. */
export async function setErrorAssignee(db: D1Database, groupId: string, assignee: Actor | null, actor: Actor, now: Date): Promise<boolean> {
  const nowIso = now.toISOString();
  const r = await db
    .prepare('UPDATE error_groups SET assignee_id = ?, assignee_email = ?, updated_at = ? WHERE id = ?')
    .bind(assignee?.id ?? null, assignee?.email ?? null, nowIso, groupId)
    .run();
  if (((r.meta as { changes?: number } | undefined)?.changes ?? 0) === 0) return false;
  await db
    .prepare("INSERT INTO error_group_activity (id, group_id, kind, body, actor_id, actor_email, created_at) VALUES (?, ?, 'assign', ?, ?, ?, ?)")
    .bind(id('ega'), groupId, assignee ? assignee.email || assignee.id : null, actor.id, actor.email, nowIso)
    .run();
  return true;
}

export async function addErrorNote(db: D1Database, groupId: string, body: string, actor: Actor, now: Date): Promise<ErrorActivityRow | null> {
  if (!(await getErrorGroup(db, groupId))) return null;
  const row: ErrorActivityRow = {
    id: id('ega'),
    group_id: groupId,
    kind: 'note',
    from_status: null,
    to_status: null,
    body,
    actor_id: actor.id,
    actor_email: actor.email,
    created_at: now.toISOString(),
  };
  await db
    .prepare("INSERT INTO error_group_activity (id, group_id, kind, body, actor_id, actor_email, created_at) VALUES (?, ?, 'note', ?, ?, ?, ?)")
    .bind(row.id, groupId, body, actor.id, actor.email, row.created_at)
    .run();
  return row;
}

export async function recordAlert(db: D1Database, groupId: string, body: string, now: Date): Promise<void> {
  const nowIso = now.toISOString();
  await db.batch([
    db.prepare('UPDATE error_groups SET last_alert_at = ? WHERE id = ?').bind(nowIso, groupId),
    db.prepare("INSERT INTO error_group_activity (id, group_id, kind, body, created_at) VALUES (?, ?, 'alert', ?, ?)").bind(id('ega'), groupId, body, nowIso),
  ]);
}

/**
 * Deletes everything a release E2E run created: groups whose every
 * occurrence was a test event and carry the given reference.
 */
export async function deleteTestGroupByRef(db: D1Database, ref: string): Promise<number> {
  const hit = await findByRef(db, ref);
  if (!hit) return 0;
  const group = await getErrorGroup(db, hit.group_id);
  if (!group || group.test !== 1) return 0;
  await deleteGroups(db, [group.id]);
  return 1;
}

async function deleteGroups(db: D1Database, ids: string[]): Promise<void> {
  for (const gid of ids) {
    await db.batch([
      db
        .prepare(
          // Led by the group's refs (idx_error_refs_group, then the diagnostics' primary key): never a scan of
          // error_diagnostics. The EXISTS keeps the owner rule: same app, and the same user when both name one
          `DELETE FROM error_diagnostics
           WHERE ref IN (SELECT r.ref FROM error_refs r WHERE r.group_id = ?)
             AND EXISTS (
               SELECT 1 FROM error_refs r
               JOIN error_groups g ON g.id = r.group_id
               WHERE r.ref = error_diagnostics.ref
                 AND g.app = error_diagnostics.app
                 AND (r.user_id IS NULL OR error_diagnostics.user_id IS NULL OR error_diagnostics.user_id = r.user_id)
                 AND r.group_id = ?
             )`,
        )
        .bind(gid, gid),
      db.prepare('DELETE FROM error_events WHERE group_id = ?').bind(gid),
      db.prepare('DELETE FROM error_refs WHERE group_id = ?').bind(gid),
      db.prepare('DELETE FROM error_group_users WHERE group_id = ?').bind(gid),
      db.prepare('DELETE FROM error_group_releases WHERE group_id = ?').bind(gid),
      db.prepare('DELETE FROM error_hourly WHERE group_id = ?').bind(gid),
      db.prepare('DELETE FROM error_group_activity WHERE group_id = ?').bind(gid),
      db.prepare('DELETE FROM error_actions WHERE group_id = ?').bind(gid),
      db.prepare('DELETE FROM error_groups WHERE id = ?').bind(gid),
    ]);
  }
}

/**
 * Retention (daily cron): samples, references, hourly counts and user keys
 * older than 30 days; expired rate counters; groups not seen for 90 days and
 * test groups older than a day.
 */
export async function pruneErrorData(
  db: D1Database,
  now: Date,
  days = effectiveErrorDays(now.getTime()),
  /** Stale groups deleted per call (each is its own batch); the purge run's events step keeps it small to fit its budget */
  groupLimit = 500,
): Promise<{ events: number; groups: number }> {
  const cutoff = new Date(now.getTime() - days * 86400_000).toISOString();
  const results = await db.batch([
    // Prune expired diagnostics by created_at (idx_error_diagnostics_created), then any linked to pruned error_refs (idx_error_refs_created)
    db.prepare('DELETE FROM error_diagnostics WHERE created_at < ?').bind(cutoff),
    db
      .prepare(
        `DELETE FROM error_diagnostics
         WHERE ref IN (SELECT r.ref FROM error_refs r WHERE r.created_at < ?)
           AND EXISTS (
             SELECT 1 FROM error_refs r
             JOIN error_groups g ON g.id = r.group_id
             WHERE r.ref = error_diagnostics.ref
               AND g.app = error_diagnostics.app
               AND (r.user_id IS NULL OR error_diagnostics.user_id IS NULL OR error_diagnostics.user_id = r.user_id)
               AND r.created_at < ?
           )`,
      )
      .bind(cutoff, cutoff),
    db.prepare('DELETE FROM error_events WHERE received_at < ?').bind(cutoff),
    db.prepare('DELETE FROM error_refs WHERE created_at < ?').bind(cutoff),
    db.prepare('DELETE FROM error_hourly WHERE hour < ?').bind(cutoff.slice(0, 13)),
    db.prepare('DELETE FROM error_rate WHERE expires_at < ?').bind(now.toISOString()),
    // Resolve watermarks outlive any late queue delivery long before this (idx_error_action_versions_updated)
    db.prepare('DELETE FROM error_action_versions WHERE updated_at < ?').bind(cutoff),
    db.prepare('DELETE FROM error_group_users WHERE group_id IN (SELECT id FROM error_groups WHERE last_seen < ?)').bind(cutoff),
    db.prepare('UPDATE error_groups SET samples = (SELECT COUNT(*) FROM error_events e WHERE e.group_id = error_groups.id) WHERE last_seen < ?').bind(cutoff),
  ]);
  const stale = await db
    .prepare('SELECT id FROM error_groups WHERE last_seen < ? OR (test = 1 AND last_seen < ?) LIMIT ?')
    .bind(new Date(now.getTime() - 90 * 86400_000).toISOString(), new Date(now.getTime() - 86400_000).toISOString(), groupLimit)
    .all<{ id: string }>();
  const ids = (stale.results ?? []).map((r) => r.id);
  await deleteGroups(db, ids);
  return { events: (results[2] as { meta?: { changes?: number } }).meta?.changes ?? 0, groups: ids.length };
}
