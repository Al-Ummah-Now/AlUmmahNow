/**
 * CSAM cases (docs/specs/CSAM-RESPONSE.md): intake, mapping, the account freeze, the report, the
 * legal hold, retention and the access log. Super admins only (routers/csam.router.ts checks).
 *
 * api-videos owns the takedown and the evidence (/internal/csam/*); this module owns the case:
 * who did what, when it was reported, and when its evidence may go.
 */
import {
  CSAM_RETENTION_MIN_DAYS,
  csamRetainUntil,
  csamUrlKey,
  csamUrlRefusal,
  REPORT_ENTITY_TYPES,
  scanCsamUrls,
  newErrorRef,
  scrubEvent,
  validCsamRetentionDays,
  type AdminChannelDetail,
  type AdminUserDetail,
  type AdminVideoDetail,
  type CsamAccessAction,
  type CsamAccounts,
  type CsamAccessLogEntry,
  type CsamAuthRequestState,
  type CsamCaseDetail,
  type CsamCaseStatus,
  type CsamCaseSummary,
  type CsamEmailCheckPage,
  type CsamEvidenceManifest,
  type CsamFreezeState,
  type CsamRefusedUrl,
  type CsamReportFacts,
  type CsamResolution,
  type ReportableEntityType,
  type CsamSettings,
  type CsamTakedownJob,
} from '@al-ummah/shared-types';
import { DEFAULT_TENANT_ID } from '@al-ummah/tenancy';
import { platformStore, tenantIdOf } from '@al-ummah/tenancy/worker';
import type { AdminBindings } from '../base/types';
import { callVideos, fetchVideosRaw, VideosError, type VideosClientEnv } from './content/videosClient';
import { buildEvidence, getRow, insertSending, type MirrorRow } from './authModeration';
import { enqueueSend, type QueueEnv } from './authModerationQueue';
import { logger } from './logger';
import { pageLimit } from '../middleware/page-limit';
import { brandOriginOfEnv } from '@al-ummah/tenancy';

export type CsamEnv = AdminBindings & VideosClientEnv & Omit<QueueEnv, 'REPORTS_DB'>;
type Db = AdminBindings['REPORTS_DB'];

export class CsamError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 503, readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** Actors recorded for the platform's own actions. */
export const WEBHOOK_ACTOR = 'cloudflare-webhook';
export const RETENTION_ACTOR = 'retention-sweep';
const MAX_URLS = 200;
const REPORT_ID = /^[A-Za-z0-9-]{3,64}$/;
export const CASE_ID = /^[A-Za-z0-9-]{8,64}$/;

interface CaseRow {
  id: string;
  matched_url: string;
  url_key: string;
  source: 'paste' | 'webhook';
  status: CsamCaseStatus;
  item_kind: string | null;
  /** What the case is about, as reports name it (lib/moderation/takedown.ts) */
  item_type: string | null;
  item_id: string | null;
  resolution: string | null;
  uploader_id: string | null;
  job_id: string | null;
  freeze: string | null;
  facts: string | null;
  detected_at: string;
  created_by: string;
  report_id: string | null;
  reported_at: string | null;
  reported_by: string | null;
  legal_hold: number;
  legal_hold_reason: string | null;
  evidence_deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

const json = <T>(text: string | null): T | null => {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};
const nowIso = () => new Date().toISOString();
const csam = { base: '/internal/csam' as const };

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function setting(db: Db, key: string): Promise<string | null> {
  return (await db.prepare('SELECT value FROM csam_settings WHERE key = ?').bind(key).first<{ value: string }>())?.value ?? null;
}

/** One for the whole platform: a brand's admin reads them and can't change them. */
async function putSetting(env: CsamEnv, key: string, value: string, actorId: string): Promise<void> {
  if (tenantIdOf(env) !== DEFAULT_TENANT_ID) throw new CsamError(403, 'forbidden', 'These settings are one for the whole platform');
  await env.REPORTS_DB
    .prepare('INSERT INTO csam_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
    .bind(key, value, actorId, nowIso())
    .run();
}

export async function retentionDays(db: Db): Promise<number> {
  const days = Number(await setting(db, 'retention_days'));
  return validCsamRetentionDays(days) ? days : CSAM_RETENTION_MIN_DAYS;
}

export function webhookUrlFor(env: Pick<AdminBindings, 'ENVIRONMENT'>): string {
  return `${brandOriginOfEnv(env, 'adminApi')}/webhooks/cloudflare/notifications`;
}

export async function readSettings(env: CsamEnv): Promise<CsamSettings> {
  return { retentionDays: await retentionDays(platformStore(env, 'REPORTS_DB')), webhookConfigured: !!(await setting(platformStore(env, 'REPORTS_DB'), 'webhook_secret_sha256')), webhookUrl: webhookUrlFor(env) };
}

export async function setRetentionDays(env: CsamEnv, days: unknown, actorId: string): Promise<CsamSettings> {
  if (!validCsamRetentionDays(days)) throw new CsamError(400, 'invalid_retention', `Retention is a whole number of days from ${CSAM_RETENTION_MIN_DAYS}`);
  const before = await retentionDays(platformStore(env, 'REPORTS_DB'));
  await putSetting(env, 'retention_days', String(days), actorId);
  await logAccess(env.REPORTS_DB, { caseId: null, actorId, action: 'settings.changed', detail: { retentionDays: { from: before, to: days } } });
  return readSettings(env);
}

const sha256Hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');

/** A new webhook secret: shown once, stored as its SHA-256. Replaces the old one. */
export async function generateWebhookSecret(env: CsamEnv, actorId: string): Promise<{ secret: string; webhookUrl: string }> {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const secret = btoa(String.fromCharCode(...raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await putSetting(env, 'webhook_secret_sha256', await sha256Hex(secret), actorId);
  await logAccess(env.REPORTS_DB, { caseId: null, actorId, action: 'webhook.secret.generated' });
  return { secret, webhookUrl: webhookUrlFor(env) };
}

/** Constant-time check of Cloudflare's `cf-webhook-auth` header against the stored hash. */
export async function webhookSecretMatches(db: Db, provided: string | null | undefined): Promise<boolean> {
  const stored = await setting(db, 'webhook_secret_sha256');
  if (!stored || !provided || provided.length > 256) return false;
  const given = await sha256Hex(provided);
  let diff = given.length ^ stored.length;
  for (let i = 0; i < Math.max(given.length, stored.length); i++) diff |= (given.charCodeAt(i) || 0) ^ (stored.charCodeAt(i) || 0);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// The access log (append-only: the table refuses updates and deletes)
// ---------------------------------------------------------------------------

export async function logAccess(db: Db, entry: { caseId: string | null; actorId: string; action: CsamAccessAction; detail?: Record<string, unknown> }): Promise<void> {
  await db
    .prepare('INSERT INTO csam_access_log (id, case_id, actor_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), entry.caseId, entry.actorId, entry.action, entry.detail ? JSON.stringify(entry.detail) : null, nowIso())
    .run();
}

export async function accessLog(db: Db, caseId: string | null, limit = 200): Promise<CsamAccessLogEntry[]> {
  const { results } = await db
    .prepare(`SELECT * FROM csam_access_log WHERE ${caseId ? 'case_id = ?' : 'case_id IS NULL'} ORDER BY created_at DESC LIMIT ?`)
    .bind(...(caseId ? [caseId, limit] : [limit]))
    .all<{ id: string; case_id: string | null; actor_id: string; action: CsamAccessAction; detail: string | null; created_at: string }>();
  return (results ?? []).map((r) => ({ id: r.id, caseId: r.case_id, actorId: r.actor_id, action: r.action, detail: json(r.detail), createdAt: r.created_at }));
}

// ---------------------------------------------------------------------------
// Errors page flags
// ---------------------------------------------------------------------------

async function flag(env: CsamEnv, input: { key: string; title: string; message: string; itemId: string; itemUrl: string }): Promise<void> {
  const event = scrubEvent({
    app: 'admin-api',
    kind: 'action',
    ref: newErrorRef(),
    message: input.message,
    environment: env.ENVIRONMENT,
    occurredAt: nowIso(),
    action: { key: input.key, source: 'other', title: input.title, itemType: 'csam-case', itemId: input.itemId, itemUrl: input.itemUrl },
  });
  if (!event) return;
  try {
    const { ingestAndAlert } = await import('../endpoints/errors/ErrorsIngest');
    await ingestAndAlert(env, [event]);
  } catch (error) {
    logger.error('[CSAM] Could not flag the Errors page', { key: input.key, error: error instanceof Error ? error.message : String(error) });
  }
}

async function resolveFlag(env: CsamEnv, key: string): Promise<void> {
  try {
    const { enqueueIngest } = await import('../endpoints/errors/ErrorsIngest');
    await enqueueIngest(env, { v: 1, events: [], resolved: [key], trustedRetry: true, receivedAt: nowIso() });
  } catch (error) {
    logger.error('[CSAM] Could not resolve the Errors page flag', { key, error: error instanceof Error ? error.message : String(error) });
  }
}

export const reportFlagKey = (caseId: string) => `csam:${caseId}`;
const caseUrl = (caseId: string) => `/moderation/csam/${caseId}`;

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

async function getCase(db: Db, id: string): Promise<CaseRow> {
  if (!CASE_ID.test(id)) throw new CsamError(404, 'not_found');
  const row = await db.prepare('SELECT * FROM csam_cases WHERE id = ?').bind(id).first<CaseRow>();
  if (!row) throw new CsamError(404, 'not_found');
  return row;
}

async function updateCase(db: Db, id: string, fields: Partial<Omit<CaseRow, 'id'>>): Promise<void> {
  const entries = Object.entries({ ...fields, updated_at: nowIso() });
  await db
    .prepare(`UPDATE csam_cases SET ${entries.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`)
    .bind(...entries.map(([, v]) => v ?? null), id)
    .run();
}

function summaryOf(row: CaseRow, days: number): CsamCaseSummary {
  return {
    id: row.id,
    matchedUrl: row.matched_url,
    source: row.source,
    status: row.status,
    itemKind: (row.item_kind as CsamCaseSummary['itemKind']) ?? null,
    uploaderId: row.uploader_id,
    detectedAt: row.detected_at,
    reportedAt: row.reported_at,
    legalHold: row.legal_hold === 1,
    evidenceDeletedAt: row.evidence_deleted_at,
    retainUntil: row.evidence_deleted_at ? null : csamRetainUntil({ reportedAt: row.reported_at, legalHold: row.legal_hold === 1 }, days),
  };
}

export async function listCases(env: CsamEnv, query: { status?: string; limit?: number; offset?: number }): Promise<CsamCaseSummary[]> {
  return (await listCasesPage(env, query)).items;
}

/** A page of cases, newest first; `more` when another page follows (one extra row is read to know). */
export async function listCasesPage(env: CsamEnv, query: { status?: string; limit?: number; offset?: number }): Promise<{ items: CsamCaseSummary[]; more: boolean }> {
  const days = await retentionDays(platformStore(env, 'REPORTS_DB'));
  const limit = pageLimit(query.limit, 100);
  const offset = Math.max(0, Math.floor(Number(query.offset) || 0));
  const { results } = query.status
    ? await env.REPORTS_DB.prepare('SELECT * FROM csam_cases WHERE status = ? ORDER BY created_at DESC LIMIT ? OFFSET ?').bind(query.status, limit + 1, offset).all<CaseRow>()
    : await env.REPORTS_DB.prepare('SELECT * FROM csam_cases ORDER BY created_at DESC LIMIT ? OFFSET ?').bind(limit + 1, offset).all<CaseRow>();
  const rows = results ?? [];
  return { items: rows.slice(0, limit).map((r) => summaryOf(r, days)), more: rows.length > limit };
}

/**
 * The uploader's email as the report states it: their sign-in account's, read by user id, also when the
 * account was deleted and is not purged yet. Never the profile's copy.
 */
async function uploaderAccount(env: CsamEnv, userId: string | null): Promise<Pick<CsamReportFacts['uploader'], 'email' | 'emailSource'>> {
  if (!userId) return { email: null, emailSource: null };
  try {
    const { accounts } = await callVideos<CsamAccounts>(env, '/accounts', { ...csam, method: 'POST', json: { ids: [userId] } });
    const account = accounts[userId];
    if (!account) return { email: null, emailSource: 'none' };
    return { email: account.email, emailSource: account.deleted ? 'deleted_account' : 'auth' };
  } catch (error) {
    logger.warn('[CSAM] Could not read the uploader account for the report facts', { error: error instanceof Error ? error.message : String(error) });
    return { email: null, emailSource: 'unavailable' };
  }
}

/** What the CyberTipline asks for, read from the records while they still exist. */
async function captureFacts(env: CsamEnv, matchedUrl: string, detectedAt: string, r: CsamResolution | null): Promise<CsamReportFacts> {
  const quiet = async <T>(path: string): Promise<T | null> => {
    try {
      return await callVideos<T>(env, path);
    } catch (error) {
      if (!(error instanceof VideosError && error.status === 404)) logger.warn('[CSAM] Could not read a record for the report facts', { path, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  };
  const user = r?.uploaderId ? await quiet<AdminUserDetail>(`/users/${encodeURIComponent(r.uploaderId)}`) : null;
  const channel = r?.channelId ? await quiet<AdminChannelDetail>(`/channels/${encodeURIComponent(r.channelId)}`) : null;
  const video = r?.videoId ? await quiet<AdminVideoDetail>(`/videos/${encodeURIComponent(r.videoId)}`) : null;
  const account = await uploaderAccount(env, r?.uploaderId ?? null);
  return {
    matchedUrl,
    detectedAt,
    incidentTimeZone: 'UTC',
    itemKind: r?.kind ?? 'video',
    itemId: r?.videoId ?? r?.postId ?? r?.commentId ?? r?.streamId ?? r?.imagePath ?? null,
    uploadedAt: video?.createdAt ?? null,
    uploader: {
      userId: r?.uploaderId ?? null,
      ...account,
      displayName: user?.displayName ?? null,
      handle: user?.userName ?? null,
      channelId: r?.channelId ?? null,
      channelName: channel?.name ?? null,
      ipAddress: null,
    },
    evidenceFiles: [],
  };
}

const EMAIL_CHECK_PAGE = 50;

/**
 * The cases (one page, by id) whose captured email is not their uploader's account email: an email
 * captured before its source was kept may be the profile's copy. Reads only; the captured facts stay
 * as they are. Each page read is logged. Here and not in an admin job: the link between an account and
 * a case lives only in csam_cases.
 */
export async function checkCaseEmails(env: CsamEnv, after: string | undefined, actorId: string): Promise<CsamEmailCheckPage> {
  if (after !== undefined && !CASE_ID.test(after)) throw new CsamError(400, 'invalid_request');
  const { results } = await env.REPORTS_DB
    .prepare('SELECT id, uploader_id, facts FROM csam_cases WHERE id > ? ORDER BY id LIMIT ?')
    .bind(after ?? '', EMAIL_CHECK_PAGE)
    .all<{ id: string; uploader_id: string | null; facts: string | null }>();
  const rows = results ?? [];
  const users = rows.flatMap((r) => (r.uploader_id ? [r.uploader_id] : []));
  // The same lookup the capture uses: deleted accounts that are not purged yet included
  const accounts = users.length ? (await callVideos<CsamAccounts>(env, '/accounts', { ...csam, method: 'POST', json: { ids: [...new Set(users)] } })).accounts : {};
  const items = rows.flatMap((r) => {
    if (!r.uploader_id) return [];
    const captured = json<CsamReportFacts>(r.facts)?.uploader?.email?.trim().toLowerCase() || null;
    const account = accounts[r.uploader_id]?.email ?? null;
    return captured && captured !== account ? [{ caseId: r.id, userId: r.uploader_id, captured, account }] : [];
  });
  await logAccess(env.REPORTS_DB, { caseId: null, actorId, action: 'cases.email_checked', detail: { checked: rows.length, found: items.length } });
  return { checked: rows.length, items, next: rows.length === EMAIL_CHECK_PAGE ? rows[rows.length - 1].id : null };
}

/** Bans on videos at once, and asks Auth to sign the account out everywhere and suspend it. */
/**
 * The ban and Auth request reasons are read by moderators who cannot open CSAM cases, so they never
 * say why: the link between an account and a CSAM case lives only in csam_cases.
 */
function neutralReason(caseId: string): string {
  return `Trust and safety action (ref ${caseId})`;
}

/** `accountOnly`: the videos profile was erased. Nothing is written about the account on videos, and only Auth is asked. */
async function freezeUploader(env: CsamEnv, row: CaseRow, uploaderId: string, actorId: string, accountOnly = false): Promise<CsamFreezeState> {
  const state: CsamFreezeState = json<CsamFreezeState>(row.freeze) ?? {};
  if (accountOnly) {
    Object.assign(state, { ban: 'no_uploader', account: uploaderId });
    // Kept with the freeze only: the report names the account, the case does not. Asked again while it could not be read
    if (state.accountEmailSource === undefined || state.accountEmailSource === 'unavailable') {
      const { email, emailSource } = await uploaderAccount(env, uploaderId);
      Object.assign(state, { accountEmail: email, accountEmailSource: emailSource });
    }
  }
  try {
    if (!state.ban) {
      try {
        await callVideos(env, `/users/${encodeURIComponent(uploaderId)}/ban`, { method: 'POST', json: { reason: neutralReason(row.id) }, actorId });
        state.ban = 'banned';
      } catch (error) {
        if (error instanceof VideosError && error.status === 409) state.ban = 'already_banned';
        else throw error;
      }
    }
    for (const action of ['revoke_sessions', 'suspend_account'] as const) {
      const field = action === 'revoke_sessions' ? 'revokeSessions' : 'suspendAccount';
      if (state[field]) continue;
      const key = `csam:${row.id}:${action}`;
      const existing = await env.REPORTS_DB.prepare('SELECT id FROM auth_moderation_requests WHERE idempotency_key = ?').bind(key).first<{ id: string }>();
      const id = existing?.id ?? `areq_${crypto.randomUUID().replace(/-/g, '')}`;
      if (!existing) {
        await insertSending(env.REPORTS_DB as never, {
          id,
          subject_user_id: uploaderId,
          action,
          reason_category: 'sexual_content',
          reason: neutralReason(row.id),
          // The user's admin page only: never a link to the matched content
          evidence: buildEvidence({ adminWebUrl: env.ADMIN_WEB_URL, subjectUserId: uploaderId }),
          requested_by_id: actorId,
          requested_by_name: 'CSAM response',
          idempotency_key: key,
        });
        await enqueueSend(env as never, { id, subject_user_id: uploaderId }, actorId);
      }
      state[field] = id;
    }
    delete state.error;
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
    await flag(env, { key: `csam-freeze:${row.id}`, title: 'CSAM case: uploader not frozen', message: `Case ${row.id}: freezing the uploader failed (${state.error}). Retry from the case page.`, itemId: row.id, itemUrl: caseUrl(row.id) });
  }
  await updateCase(env.REPORTS_DB, row.id, { freeze: JSON.stringify(state) });
  if (!state.error) await resolveFlag(env, `csam-freeze:${row.id}`);
  return state;
}

export interface ItemRef {
  type: ReportableEntityType;
  id: string;
}

/** The item a case's resolution takes down, as reports name it (an account's own image is no reportable item). */
export function itemOfCase(r: CsamResolution): ItemRef | null {
  const of = (type: ReportableEntityType, id: string | null | undefined): ItemRef | null => (id ? { type, id } : null);
  switch (r.kind) {
    case 'video':
    case 'video_thumbnail':
      return of('video', r.videoId);
    case 'post_image':
      return of('post', r.postId);
    case 'comment':
      return of('comment', r.commentId);
    case 'live_stream':
      return of('livestream', r.streamId);
    case 'channel_image':
      return of('channel', r.channelId);
    default:
      return null;
  }
}

/** SQL: the case (alias `c`) keeps its item from everyone else: what it removed for good, a channel (one of its images) while it is open. */
const hides = (c: string) => `(${c}.item_type <> 'channel' OR ${c}.status <> 'closed')`;

/**
 * The given items that cases are about, as `type:id` (idx_csam_cases_item); `openOnly`: cases that are not closed.
 * Nothing else about a case leaves this module for the reports.
 */
export async function casesAbout(db: Db, items: ItemRef[], openOnly = false): Promise<Set<string>> {
  if (items.length === 0) return new Set();
  const { results } = await db
    .prepare(
      `SELECT DISTINCT c.item_type, c.item_id FROM json_each(?) j CROSS JOIN csam_cases c INDEXED BY idx_csam_cases_item
       ON c.item_id IS NOT NULL AND c.item_type = json_extract(j.value, '$[0]') AND c.item_id = json_extract(j.value, '$[1]') WHERE ${openOnly ? "c.status <> 'closed'" : hides('c')}`,
    )
    .bind(JSON.stringify(items.map((i) => [i.type, i.id])))
    .all<{ item_type: string; item_id: string }>();
  return new Set((results ?? []).map((r) => `${r.item_type}:${r.item_id}`));
}

/** SQL: every video a case keeps from everyone else (any case about a video does: `hides`), from the index alone. */
export const VIDEOS_UNDER_CASE_SQL = `SELECT DISTINCT c.item_id FROM csam_cases c INDEXED BY idx_csam_cases_item WHERE c.item_type = 'video' AND c.item_id IS NOT NULL`;

/** Those videos: a few rows. */
export async function videosUnderCase(db: Db): Promise<string[]> {
  const { results } = await db
    .prepare(VIDEOS_UNDER_CASE_SQL)
    .all<{ item_id: string }>();
  return (results ?? []).map((r) => r.item_id);
}

/** The items of one kind a case keeps from everyone else: a few rows. */
export async function itemsUnderCase(db: Db, type: ItemRef['type']): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT DISTINCT c.item_id FROM csam_cases c INDEXED BY idx_csam_cases_item WHERE c.item_type = ? AND c.item_id IS NOT NULL AND ${hides('c')}`)
    .bind(type)
    .all<{ item_id: string }>();
  return (results ?? []).map((r) => r.item_id);
}

/** SQL: no case is about the item a reports row (alias `a`) names. */
export const noCaseAboutSql = (a: string): string =>
  `NOT EXISTS (SELECT 1 FROM csam_cases tc INDEXED BY idx_csam_cases_item WHERE tc.item_id IS NOT NULL AND tc.item_type = ${a}.entity_type AND tc.item_id = ${a}.entity_id AND ${hides('tc')})`;

/** SQL: no case is about the item a moderation_signals row (alias `a`) is about, or about what that is on. */
export const noCaseAboutSignalSql = (a: string): string =>
  `NOT EXISTS (SELECT 1 FROM csam_cases tc INDEXED BY idx_csam_cases_item WHERE tc.item_id IS NOT NULL AND tc.item_type IN ('video', 'livestream', 'comment', 'post', 'live_chat') AND tc.item_id IN (${a}.subject_id, ${a}.parent_id))`;

/**
 * SQL: no case is about the comment or message a moderation_appeals row (alias `a`) is about, or about what that is on. Only
 * its check says what it is on, so an appeal whose check is gone counts as under a case.
 */
export const noCaseAboutAppealSql = (a: string): string =>
  `EXISTS (SELECT 1 FROM moderation_signals ts WHERE ts.id = ${a}.signal_id AND ts.subject_id = ${a}.subject_id AND ${noCaseAboutSignalSql('ts')})`;

/**
 * SQL: no case is about the subject of a content_reviews row (alias `a`). A review names an audio track as
 * `<videoId>:<trackId>`, a post as `<channelId>/<postId>`, a channel image by its channel and an account image by its
 * account; a case about a channel image or an account image counts only while it is open.
 */
export const noCaseAboutReviewSql = (a: string): string =>
  `NOT EXISTS (SELECT 1 FROM csam_cases tc INDEXED BY idx_csam_cases_item WHERE tc.item_id IS NOT NULL
     AND tc.item_type = CASE ${a}.subject_type WHEN 'audio_track' THEN 'video' WHEN 'avatar' THEN 'channel' WHEN 'banner' THEN 'channel' WHEN 'channel_design' THEN 'channel' ELSE ${a}.subject_type END
     AND tc.item_id = CASE ${a}.subject_type WHEN 'audio_track' THEN substr(${a}.subject_id, 1, instr(${a}.subject_id, ':') - 1) WHEN 'post' THEN substr(${a}.subject_id, instr(${a}.subject_id, '/') + 1) ELSE ${a}.subject_id END
     AND ${hides('tc')})
   AND NOT (${a}.subject_type IN ('profile_picture', 'profile_banner') AND EXISTS (SELECT 1 FROM csam_cases tc INDEXED BY idx_csam_cases_profile_image
     WHERE tc.item_kind = 'profile_image' AND tc.uploader_id = ${a}.subject_id AND tc.status <> 'closed'))`;

/** Starts the takedown of a mapped case and freezes its uploader. */
async function containCase(env: CsamEnv, row: CaseRow, resolution: CsamResolution, actorId: string): Promise<void> {
  const facts = await captureFacts(env, row.matched_url, row.detected_at, resolution);
  // First: from here on only super admins see the item in the reports
  const item = itemOfCase(resolution);
  await updateCase(env.REPORTS_DB, row.id, { item_type: item?.type ?? null, item_id: item?.id ?? null });
  const out = await callVideos<{ job: { id: string }; account?: string }>(env, '/contain', { ...csam, method: 'POST', json: { caseId: row.id, matchedUrl: row.matched_url, resolution }, actorId });
  await updateCase(env.REPORTS_DB, row.id, {
    status: 'containing',
    resolution: JSON.stringify(resolution),
    item_kind: resolution.kind,
    uploader_id: resolution.uploaderId,
    job_id: out.job.id,
    facts: JSON.stringify(facts),
  });
  if (resolution.uploaderId) await freezeUploader(env, { ...row, freeze: null }, resolution.uploaderId, actorId);
  else if (out.account) await freezeUploader(env, { ...row, freeze: null }, out.account, actorId, true);
}

/**
 * Opens one case per matched URL in the text (a pasted email, a list, a webhook body). URLs with an
 * open case join it; a mapped URL is taken down at once; the rest wait for a hand mapping.
 */
export async function openCases(env: CsamEnv, input: { text: string; source: 'paste' | 'webhook'; actorId: string }): Promise<{ cases: CsamCaseSummary[]; existing: string[]; refused: CsamRefusedUrl[] }> {
  const scanned = scanCsamUrls(input.text.slice(0, 256 * 1024));
  const urls = scanned.urls.slice(0, MAX_URLS);
  const days = await retentionDays(platformStore(env, 'REPORTS_DB'));
  const cases: CsamCaseSummary[] = [];
  const existing: string[] = [];
  // Said back to the person: what was left out, and why
  const refused: CsamRefusedUrl[] = scanned.others.map((url) => ({ url, reason: csamUrlRefusal(url) ?? 'other_site' }));
  const refuse = (url: string, reason: CsamRefusedUrl['reason']) => void (refused.length < 100 && refused.push({ url: url.slice(0, 500), reason }));
  for (const url of urls) {
    const refusal = csamUrlRefusal(url);
    const key = csamUrlKey(url);
    if (refusal || !key) {
      refuse(url, refusal ?? 'not_a_url');
      continue;
    }
    const open = await env.REPORTS_DB.prepare("SELECT * FROM csam_cases WHERE url_key = ? AND status != 'closed'").bind(key).first<CaseRow>();
    if (open) {
      existing.push(open.id);
      continue;
    }
    const resolved = await callVideos<{ ok: boolean; reason?: string; resolution?: CsamResolution }>(env, '/resolve', { ...csam, method: 'POST', json: { url } });
    if (!resolved.ok && resolved.reason === 'not_ours') {
      refuse(url, 'other_site');
      continue;
    }
    const at = nowIso();
    const id = crypto.randomUUID();
    const inserted = await env.REPORTS_DB
      .prepare("INSERT OR IGNORE INTO csam_cases (id, matched_url, url_key, source, status, detected_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'unmapped', ?, ?, ?, ?)")
      .bind(id, url, key, input.source, at, input.actorId, at, at)
      .run();
    if (!(inserted as { meta?: { changes?: number } }).meta?.changes) {
      const raced = await env.REPORTS_DB.prepare("SELECT id FROM csam_cases WHERE url_key = ? AND status != 'closed'").bind(key).first<{ id: string }>();
      if (raced) existing.push(raced.id);
      continue;
    }
    await logAccess(env.REPORTS_DB, { caseId: id, actorId: input.actorId, action: 'case.opened', detail: { source: input.source } });
    let row = await getCase(env.REPORTS_DB, id);
    if (resolved.ok && resolved.resolution) {
      try {
        await containCase(env, row, resolved.resolution, input.actorId);
      } catch (error) {
        logger.error('[CSAM] Takedown could not start', { caseId: id, error: error instanceof Error ? error.message : String(error) });
        await updateCase(env.REPORTS_DB, id, { status: 'containment_failed' });
        await flag(env, { key: `csam-contain:${id}`, title: 'CSAM takedown did not start', message: `Case ${id}: the takedown could not start. Retry from the case page.`, itemId: id, itemUrl: caseUrl(id) });
      }
      row = await getCase(env.REPORTS_DB, id);
    } else {
      await updateCase(env.REPORTS_DB, id, { facts: JSON.stringify(await captureFacts(env, url, at, null)) });
    }
    await flag(env, {
      key: reportFlagKey(id),
      title: 'CSAM match: report to the NCMEC CyberTipline',
      message: row.status === 'unmapped' ? `Case ${id}: map the URL to its item, then report it.` : `Case ${id}: the item is being taken down; report it to the CyberTipline.`,
      itemId: id,
      itemUrl: caseUrl(id),
    });
    cases.push(summaryOf(row, days));
  }
  return { cases, existing, refused };
}

/** A super admin's mapping of an unmapped case (validated by api-videos against the stores). */
export async function mapCase(env: CsamEnv, id: string, input: unknown, actorId: string): Promise<CsamCaseSummary> {
  const row = await getCase(env.REPORTS_DB, id);
  if (row.status !== 'unmapped') throw new CsamError(409, 'already_mapped');
  const resolution = await callVideos<CsamResolution>(env, '/resolve-by-hand', { ...csam, method: 'POST', json: input });
  // There is nothing to check the hand mapping against (the URL did not resolve), so the log keeps
  // exactly what was chosen: which item and which account will be taken down and frozen
  await logAccess(env.REPORTS_DB, {
    caseId: id,
    actorId,
    action: 'case.mapped',
    detail: {
      kind: resolution.kind,
      videoId: resolution.videoId ?? null,
      postId: resolution.postId ?? null,
      channelId: resolution.channelId ?? null,
      imagePath: resolution.imagePath ?? null,
      uploaderId: resolution.uploaderId,
    },
  });
  await containCase(env, row, resolution, actorId);
  return summaryOf(await getCase(env.REPORTS_DB, id), await retentionDays(platformStore(env, 'REPORTS_DB')));
}

/** The takedown job's state, brought onto the case. */
async function syncJob(env: CsamEnv, row: CaseRow): Promise<CsamTakedownJob | null> {
  if (!row.job_id) return null;
  let job: { id: string; status: CsamTakedownJob['status']; attempts: number; lastError: string | null; result: Record<string, unknown> | null; params?: { phase?: string } } | null = null;
  try {
    job = (await callVideos<{ job: typeof job }>(env, `/cases/${row.id}/job`, csam)).job;
  } catch (error) {
    logger.warn('[CSAM] Could not read the takedown job', { caseId: row.id, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
  if (!job) return null;
  if (row.status === 'containing' || row.status === 'containment_failed') {
    const status: CsamCaseStatus = job.status === 'succeeded' ? 'contained' : job.status === 'failed' ? 'containment_failed' : 'containing';
    if (status !== row.status) await updateCase(env.REPORTS_DB, row.id, { status });
    row.status = status;
  }
  return { id: job.id, status: job.status, phase: (job.result?.phase as string | undefined) ?? job.params?.phase ?? null, attempts: job.attempts, lastError: job.lastError, result: job.result };
}

async function authRequestsOf(env: CsamEnv, freeze: CsamFreezeState | null): Promise<CsamAuthRequestState[]> {
  const out: CsamAuthRequestState[] = [];
  for (const [action, id] of [['revoke_sessions', freeze?.revokeSessions], ['suspend_account', freeze?.suspendAccount]] as const) {
    if (!id) continue;
    const row = (await getRow(env.REPORTS_DB as never, id)) as MirrorRow | null;
    out.push({ id, action, status: row?.status ?? null, deliveryStatus: row?.delivery_status ?? 'unknown' });
  }
  return out;
}

export async function caseDetail(env: CsamEnv, id: string, actorId: string): Promise<CsamCaseDetail> {
  const row = await getCase(env.REPORTS_DB, id);
  const job = await syncJob(env, row);
  let manifest: CsamEvidenceManifest | null = null;
  if (!row.evidence_deleted_at && row.job_id) {
    try {
      manifest = await callVideos<CsamEvidenceManifest>(env, `/cases/${row.id}/manifest`, csam);
    } catch (error) {
      if (!(error instanceof VideosError && error.status === 404)) logger.warn('[CSAM] Could not read the evidence manifest', { caseId: id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const freeze = json<CsamFreezeState>(row.freeze);
  const captured = json<CsamReportFacts>(row.facts) ?? (await captureFacts(env, row.matched_url, row.detected_at, json<CsamResolution>(row.resolution)));
  // An erased profile's: the account the freeze knows, for the report
  const facts = freeze?.account && !captured.uploader.userId ? { ...captured, uploader: { ...captured.uploader, userId: freeze.account, email: freeze.accountEmail ?? null, emailSource: freeze.accountEmailSource ?? null } } : captured;
  const files = (manifest?.files ?? []).map((f) => ({ name: f.name, bytes: f.bytes, contentType: f.contentType, source: f.source }));
  await logAccess(env.REPORTS_DB, { caseId: id, actorId, action: 'case.viewed', detail: manifest ? { manifest: true } : undefined });
  return {
    ...summaryOf(row, await retentionDays(platformStore(env, 'REPORTS_DB'))),
    resolution: json<CsamResolution>(row.resolution),
    createdBy: row.created_by,
    reportId: row.report_id,
    reportedBy: row.reported_by,
    legalHoldReason: row.legal_hold_reason,
    freeze,
    authRequests: await authRequestsOf(env, freeze),
    job,
    evidence: manifest ? { files, missing: manifest.missing.map((m) => ({ name: m.name, reason: m.reason })), completedAt: manifest.completedAt ?? null } : null,
    facts: { ...facts, evidenceFiles: files.map((f) => ({ name: f.name, bytes: f.bytes, contentType: f.contentType })) },
  };
}

/** One evidence file, decrypted by api-videos, as an attachment. Logged before it leaves. */
export async function downloadEvidence(env: CsamEnv, id: string, name: string, actorId: string): Promise<Response> {
  const row = await getCase(env.REPORTS_DB, id);
  if (row.evidence_deleted_at) throw new CsamError(404, 'evidence_deleted');
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(name)) throw new CsamError(400, 'invalid_name');
  await logAccess(env.REPORTS_DB, { caseId: id, actorId, action: 'file.downloaded', detail: { name } });
  const upstream = await fetchVideosRaw(env, `/cases/${id}/files/${encodeURIComponent(name)}`, { ...csam, actorId });
  if (!upstream.ok) throw new CsamError(upstream.status === 404 ? 404 : 503, upstream.status === 404 ? 'not_found' : 'evidence_unavailable');
  const headers = new Headers();
  for (const h of ['content-type', 'content-disposition', 'content-length']) {
    const v = upstream.headers.get(h);
    if (v) headers.set(h, v);
  }
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Cache-Control', 'no-store, private');
  headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
  return new Response(upstream.body, { status: 200, headers });
}

/**
 * The sealed copy of a reported item's records (api-videos lib/csam/reportEvidence.ts), decrypted, as an
 * attachment. Logged before it leaves, with the other actions that belong to no case.
 */
export async function downloadReportEvidence(env: CsamEnv, type: string, id: string, actorId: string): Promise<Response> {
  if (!(REPORT_ENTITY_TYPES as readonly string[]).includes(type) || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw new CsamError(404, 'not_found');
  await logAccess(env.REPORTS_DB, { caseId: null, actorId, action: 'file.downloaded', detail: { reportedItem: `${type}:${id}` } });
  const upstream = await fetchVideosRaw(env, `/report-evidence/${encodeURIComponent(type)}/${encodeURIComponent(id)}`, { ...csam, actorId });
  if (!upstream.ok) throw new CsamError(upstream.status === 404 ? 404 : 503, upstream.status === 404 ? 'not_found' : 'evidence_unavailable');
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="reported-${type}-${id}.json"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store, private',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  });
}

export async function retryCase(env: CsamEnv, id: string, actorId: string): Promise<CsamCaseSummary> {
  const row = await getCase(env.REPORTS_DB, id);
  await logAccess(env.REPORTS_DB, { caseId: id, actorId, action: 'takedown.retried' });
  const resolution = json<CsamResolution>(row.resolution);
  if (!row.job_id && resolution) await containCase(env, row, resolution, actorId);
  else if (row.job_id) {
    await callVideos(env, '/retry', { ...csam, method: 'POST', json: { caseId: id }, actorId });
    if (row.status === 'containment_failed') await updateCase(env.REPORTS_DB, id, { status: 'containing' });
  }
  const fresh = await getCase(env.REPORTS_DB, id);
  const freeze = json<CsamFreezeState>(fresh.freeze);
  if (freeze?.error && fresh.uploader_id) await freezeUploader(env, fresh, fresh.uploader_id, actorId);
  else if (freeze?.error && freeze.account) await freezeUploader(env, fresh, freeze.account, actorId, true);
  return summaryOf(await getCase(env.REPORTS_DB, id), await retentionDays(platformStore(env, 'REPORTS_DB')));
}

export async function markReported(env: CsamEnv, id: string, input: { reportId?: unknown; reportedAt?: unknown }, actorId: string): Promise<CsamCaseSummary> {
  const row = await getCase(env.REPORTS_DB, id);
  if (row.status === 'unmapped') throw new CsamError(409, 'not_mapped', 'Map the URL to its item first');
  if (row.status === 'closed') throw new CsamError(409, 'closed');
  const reportId = typeof input.reportId === 'string' ? input.reportId.trim() : '';
  if (!REPORT_ID.test(reportId)) throw new CsamError(400, 'invalid_report_id');
  // The report time starts the retention clock, so it is set once: a later call may only correct a
  // mistyped report id, never move the time (which would bring the evidence deletion forward)
  let at: Date;
  if (row.reported_at) {
    if (input.reportedAt !== undefined && input.reportedAt !== row.reported_at) throw new CsamError(409, 'reported_at_fixed', 'The report time cannot change once recorded');
    at = new Date(row.reported_at);
  } else {
    at = typeof input.reportedAt === 'string' && !Number.isNaN(Date.parse(input.reportedAt)) ? new Date(input.reportedAt) : new Date();
    if (at.getTime() > Date.now() + 5 * 60_000 || at.getTime() < Date.parse(row.detected_at) - 86_400_000) throw new CsamError(400, 'invalid_reported_at');
  }
  await updateCase(env.REPORTS_DB, id, { status: 'reported', report_id: reportId, reported_at: at.toISOString(), reported_by: row.reported_by ?? actorId });
  await logAccess(env.REPORTS_DB, { caseId: id, actorId, action: 'case.reported', detail: { reportId, reportedAt: at.toISOString(), ...(row.report_id ? { replaces: row.report_id } : {}) } });
  await resolveFlag(env, reportFlagKey(id));
  return summaryOf(await getCase(env.REPORTS_DB, id), await retentionDays(platformStore(env, 'REPORTS_DB')));
}

export async function setLegalHold(env: CsamEnv, id: string, input: { on?: unknown; reason?: unknown }, actorId: string): Promise<CsamCaseSummary> {
  const row = await getCase(env.REPORTS_DB, id);
  if (row.evidence_deleted_at) throw new CsamError(409, 'evidence_deleted');
  const on = input.on === true;
  const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 1000) : '';
  if (!reason) throw new CsamError(400, 'reason_required');
  await updateCase(env.REPORTS_DB, id, { legal_hold: on ? 1 : 0, legal_hold_reason: on ? reason : null });
  await logAccess(env.REPORTS_DB, { caseId: id, actorId, action: on ? 'hold.set' : 'hold.lifted', detail: { reason } });
  return summaryOf(await getCase(env.REPORTS_DB, id), await retentionDays(platformStore(env, 'REPORTS_DB')));
}

/**
 * The daily retention sweep: evidence of reported cases past report + retention days, with no
 * hold, is deleted in api-videos; the case and its log stay (closed). Failures flag the admin.
 */
export async function runCsamRetention(env: CsamEnv, now = new Date()): Promise<{ deleted: number; failed: number }> {
  const days = await retentionDays(platformStore(env, 'REPORTS_DB'));
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  const { results } = await env.REPORTS_DB
    .prepare('SELECT * FROM csam_cases WHERE reported_at IS NOT NULL AND reported_at <= ? AND legal_hold = 0 AND evidence_deleted_at IS NULL ORDER BY reported_at LIMIT 20')
    .bind(cutoff)
    .all<CaseRow>();
  let deleted = 0;
  let failed = 0;
  for (const row of results ?? []) {
    // Re-checked per case with the shared rule (never before a report, never under a hold)
    const until = csamRetainUntil({ reportedAt: row.reported_at, legalHold: row.legal_hold === 1 }, days);
    if (!until || Date.parse(until) > now.getTime()) continue;
    try {
      const out = await callVideos<{ deleted: number }>(env, `/cases/${row.id}/evidence`, { ...csam, method: 'DELETE', actorId: RETENTION_ACTOR });
      await updateCase(env.REPORTS_DB, row.id, { evidence_deleted_at: now.toISOString(), status: 'closed' });
      await logAccess(env.REPORTS_DB, { caseId: row.id, actorId: RETENTION_ACTOR, action: 'evidence.deleted', detail: { objects: out.deleted, retentionDays: days } });
      deleted++;
    } catch (error) {
      failed++;
      await flag(env, { key: `csam-retention:${row.id}`, title: 'CSAM evidence retention: delete failed', message: `Case ${row.id}: the evidence past its retention could not be deleted (${error instanceof Error ? error.message : String(error)}). The sweep tries again daily.`, itemId: row.id, itemUrl: caseUrl(row.id) });
    }
  }
  return { deleted, failed };
}

/** Is it the daily retention tick (the first scheduled run after 03:00 UTC)? */
export function isCsamRetentionTick(scheduledTime: number): boolean {
  const d = new Date(scheduledTime);
  return d.getUTCHours() === 3 && d.getUTCMinutes() < 5;
}

/** The Cloudflare Notifications webhook: signed; our URLs open cases, anything else only flags. */
export async function handleCloudflareWebhook(env: CsamEnv, input: { secret: string | null | undefined; body: string }): Promise<{ status: 200 | 401 | 413; opened?: number }> {
  if (!(await webhookSecretMatches(env.REPORTS_DB, input.secret))) return { status: 401 };
  if (input.body.length > 256 * 1024) return { status: 413 };
  const out = await openCases(env, { text: input.body, source: 'webhook', actorId: WEBHOOK_ACTOR });
  if (out.cases.length || out.existing.length) return { status: 200, opened: out.cases.length };
  let alertType = 'unknown';
  try {
    const parsed = JSON.parse(input.body) as { alert_type?: unknown; name?: unknown };
    alertType = typeof parsed.alert_type === 'string' ? parsed.alert_type.slice(0, 80) : typeof parsed.name === 'string' ? parsed.name.slice(0, 80) : 'unknown';
  } catch {
    alertType = 'not JSON';
  }
  const digest = (await sha256Hex(input.body)).slice(0, 16);
  await flag(env, {
    key: `csam-webhook:${digest}`,
    title: 'Cloudflare notification without a match',
    message: `A signed Cloudflare notification (${alertType}, ${input.body.length} bytes) named none of our URLs. If it was a block, paste the CSAM email on the CSAM page.`,
    itemId: digest,
    itemUrl: '/moderation/csam',
  });
  return { status: 200, opened: 0 };
}
