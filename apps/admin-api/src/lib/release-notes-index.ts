import { safeReleaseReason } from './release-notes-reason';
import { newErrorRef, scrubEvent, type AppReleaseNotes } from '@al-ummah/shared-types';
import type { AdminBindings } from '../base/types';
import { publishNotificationChange } from './admin-notifications';
import { backoffSeconds, type QueueMessageLike } from './contact-mail-queue';
import { callVideosInternal, ProcessingApiError } from './processing/videosProcessing';
import { resolveActionItems } from './errors-store';
import legacy from './release-notes-legacy';
import { historicalReleaseCopy } from './release-notes-history';
import { logger } from './logger';
import {
  GitHubLimitError, github, releaseAsset, releaseHasFile, releasePage, releasePulls, releaseRepos, releaseSubjects, releaseTag, releaseText,
  type ReleasePage, type ReleaseProduct, type ReleaseRepo, type ReleaseSource,
} from './release-notes-source';

const queueName = 'al-ummah-now-release-notes';
export const isReleaseNotesQueue = (name: string) => name === queueName || name.startsWith(queueName + '-');
const missing = { en: 'Summary not written', ar: 'لم يُكتب الملخص بعد' };
const scan = 'scan';
const idFor = (source: ReleaseSource) => `${source.repo}:${source.tag}`;
/** A job not heard of for this long after it was due was lost, and may be queued again */
const LOST_AFTER_MS = 30 * 60_000;
/** A failed release is tried again by itself this long after it gave up */
const FAILED_RETRY_MS = 6 * 3600_000;
/** Failed and lost releases queued again per scan */
const RECOVER_PER_SCAN = 10;
/** While a release is this fresh, its notes are looked for again each hour until they are there */
const FRESH_MS = 86_400_000;
/** Deliveries before a job is a dead letter; keep max_retries of the release notes queue in wrangler = this - 1 */
const DELIVERIES = 5;
/** Cloudflare Queues delays a retry by at most 12 hours */
const MAX_QUEUE_DELAY_S = 12 * 3600;
const actionKey = (id: string) => `release-notes:${id}`;
type Work = { id: string; revision: string };
type Job = { id: string; revision: string; state: string; attempt: number; reason: string | null; source: string | null };
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

type Stage = 'GitHub feed' | 'GitHub compare patch' | 'api-videos notes' | 'assets' | 'validate' | 'db';

class ReleaseFailure extends Error {
  constructor(stage: Stage, cause: unknown) {
    const message = cause instanceof Error ? cause.message : '';
    const status = cause instanceof ProcessingApiError ? cause.status : Number(/^GitHub returned HTTP ([1-5]\d{2})$/.exec(message)?.[1]);
    const name = stage === 'db' && message.startsWith('D1_ERROR:') ? 'D1Error' : cause instanceof Error && ['SyntaxError', 'TypeError', 'TimeoutError', 'AbortError', 'RangeError', 'ZodError'].includes(cause.name)
      ? cause.name : 'Error';
    super(`${stage} ${status >= 100 && status <= 599 ? 'HTTP ' + status : name}`, { cause });
  }
}

async function atStage<T>(stage: Stage, run: () => Promise<T> | T): Promise<T> {
  try { return await run(); } catch (error) { throw new ReleaseFailure(stage, error); }
}

async function logState(env: AdminBindings, job: Work, state: string, attempt: number, reason: string | null = null, retryAt: string | null = null) {
  const db = env.REPORTS_DB;
  const now = new Date().toISOString();
  await db.batch([
    db.prepare('UPDATE release_notes_jobs SET state = ?, attempt = ?, reason = ?, updated_at = ?, retry_at = ? WHERE id = ? AND revision = ?')
      .bind(state, attempt, reason, now, retryAt, job.id, job.revision),
    db.prepare('INSERT INTO release_notes_job_log (job_id, state, attempt, reason, created_at) SELECT id, ?, ?, ?, ? FROM release_notes_jobs WHERE id = ? AND revision = ?')
      .bind(state, attempt, reason, now, job.id, job.revision),
  ]);
}

async function enqueue(env: AdminBindings, source: ReleaseSource | null, revision: string, force = false) {
  const queue = env.RELEASE_NOTES_QUEUE;
  if (!queue) throw new Error('Release notes queue is unavailable');
  const id = source ? idFor(source) : scan;
  const db = env.REPORTS_DB;
  const now = new Date().toISOString();
  const row = await db.prepare(`INSERT INTO release_notes_jobs (id, repo, tag, revision, source, state, updated_at)
    VALUES (?, ?, ?, ?, ?, 'queued', ?)
    ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, source = excluded.source,
      state = 'queued', attempt = 0, reason = NULL, updated_at = excluded.updated_at, retry_at = NULL
    WHERE ((release_notes_jobs.revision <> excluded.revision OR ?)
      AND release_notes_jobs.state IN ('failed', 'succeeded'))
      OR (release_notes_jobs.state IN ('queued', 'running', 'retrying') AND COALESCE(release_notes_jobs.retry_at, release_notes_jobs.updated_at) < ?)
    RETURNING id`)
    .bind(id, source?.repo ?? null, source?.tag ?? null, revision, source ? JSON.stringify(source) : null, now, Number(force),
      ago(LOST_AFTER_MS)).first<{ id: string }>();
  if (!row) return;
  const job = { id, revision };
  try {
    await queue.send(job);
  } catch (error) {
    await logState(env, job, 'failed', 0, 'Could not send the job to the queue');
    throw error;
  }
}

export async function requestReleaseScan(env: AdminBindings, force = false) {
  // Deduplicate overlapping manual and scheduled scans, while leaving retries to the queue.
  await enqueue(env, null, String(Math.floor(Date.now() / 300_000)), force);
}

export async function retryReleaseJob(env: AdminBindings, id: string) {
  const job = await env.REPORTS_DB.prepare('SELECT * FROM release_notes_jobs WHERE id = ?').bind(id).first<Job>();
  if (!job) return false;
  await enqueue(env, job.source ? JSON.parse(job.source) as ReleaseSource : null, crypto.randomUUID(), true);
  return true;
}

async function fingerprint(body: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const hasNotes = (env: AdminBindings, { repo, tag }: ReleaseSource) =>
  env.REPORTS_DB.prepare("SELECT 1 FROM release_notes WHERE repo = ? AND tag = ? AND json_extract(payload, '$.summary.en') <> ?").bind(repo, tag, missing.en).first();

/**
 * One page of releases older than the feed, until the history ends. The last release of a full page is left for
 * the next page, where the release before it is known.
 */
async function olderReleases(env: AdminBindings, repo: ReleaseRepo, newest: ReleasePage) {
  // The Videos history before its first published notes is recorded in release-notes-legacy.ts
  if (repo === 'AlUmmahNow') return null;
  const cursor = await env.REPORTS_DB.prepare('SELECT page, after_tag FROM release_notes_backfill WHERE repo = ?').bind(repo)
    .first<{ page: number; after_tag: string | null }>();
  if (cursor?.page === 0) return null;
  const after = cursor?.after_tag ?? newest.tags.at(-1);
  const older = newest.full && after ? await atStage('GitHub feed', () => releasePage(repo, after)) : null;
  const repeated = Boolean(older?.tags.length && older.tags[0] === newest.tags[0]);
  if (repeated) logger.warn('[ReleaseNotes] GitHub ignored the feed position; older releases are not read', { repo, after });
  const more = Boolean(older?.full) && !repeated;
  const releases = !older || repeated ? [] : more ? older.releases.filter(({ tag }) => tag !== older.tags.at(-1)) : older.releases;
  if (!cursor?.after_tag && releases.length) {
    const last = newest.releases.at(-1);
    if (last) last.previousTag ??= releases[0].tag;
  }
  return {
    releases: releases.map((entry) => ({ ...entry, backfill: true })),
    save: () => env.REPORTS_DB.prepare(`INSERT INTO release_notes_backfill (repo, page, after_tag) VALUES (?, ?, ?)
      ON CONFLICT (repo) DO UPDATE SET page = excluded.page, after_tag = excluded.after_tag`)
      .bind(repo, more ? (cursor?.page ?? 1) + 1 : 0, more ? older!.tags.at(-2)! : null).run(),
  };
}

/** Releases that gave up hours ago, or whose queue message was lost, whether or not the feed still lists them. */
async function recoverJobs(env: AdminBindings) {
  const { results } = await env.REPORTS_DB.prepare(`SELECT revision, source FROM release_notes_jobs WHERE source IS NOT NULL AND (
      (state = 'failed' AND updated_at < ?)
      OR (state IN ('queued', 'running', 'retrying') AND COALESCE(retry_at, updated_at) < ?)
    ) ORDER BY updated_at LIMIT ?`)
    .bind(ago(FAILED_RETRY_MS), ago(LOST_AFTER_MS), RECOVER_PER_SCAN).all<{ revision: string; source: string }>();
  for (const { revision, source } of results) await enqueue(env, JSON.parse(source) as ReleaseSource, revision, true);
}

async function discover(env: AdminBindings) {
  const db = env.REPORTS_DB;
  const legacyKey = 'AlUmmahNow-workflow';
  const archivedCopyKey = 'AlUmmahNow-editorial-history';
  const copyCursor = await db.prepare('SELECT page FROM release_notes_backfill WHERE repo = ?').bind(archivedCopyKey).first<{ page: number }>();
  const copyStart = copyCursor?.page ?? 0;
  const copyPage = legacy.slice(copyStart, copyStart + 8);
  if (copyPage.length) {
    const copyUpdates = copyPage.flatMap(({ tag }) => ['site', 'admin'].flatMap((product) => {
      const copy = historicalReleaseCopy(tag, product);
      if (!copy) return [];
      return [db.prepare("UPDATE release_notes SET payload = json_remove(json_patch(payload, ?), '$.historicalBody') WHERE repo = 'AlUmmahNow' AND tag = ? AND product = ?")
        .bind(JSON.stringify(copy), tag, product)];
    }));
    await db.batch([...copyUpdates, db.prepare(`INSERT INTO release_notes_backfill (repo, page) VALUES (?, ?)
      ON CONFLICT (repo) DO UPDATE SET page = MAX(page, excluded.page)`).bind(archivedCopyKey, copyStart + copyPage.length)]);
  }
  const cursor = await db.prepare('SELECT page FROM release_notes_backfill WHERE repo = ?').bind(legacyKey).first<{ page: number }>();
  const start = cursor?.page ?? 0;
  for (const [offset, old] of legacy.slice(start, start + 8).entries()) {
    const source: ReleaseSource = {
      ...old, repo: 'AlUmmahNow', body: '', backfill: true, published: true, previousTag: legacy[start + offset + 1]?.tag ?? 'v2026.11.08.2',
    };
    // GitHub releases take precedence over the older rollout record.
    if (!(await db.prepare('SELECT 1 FROM release_notes_jobs WHERE id = ?').bind(idFor(source)).first())) {
      await enqueue(env, source, 'legacy');
    }
  }
  if (start < legacy.length) {
    await db.prepare(`INSERT INTO release_notes_backfill (repo, page) VALUES (?, ?)
      ON CONFLICT (repo) DO UPDATE SET page = excluded.page`).bind(legacyKey, Math.min(start + 8, legacy.length)).run();
  }
  for (const repo of releaseRepos) {
    const newest = await atStage('GitHub feed', () => releasePage(repo));
    const older = await olderReleases(env, repo, newest);
    for (const entry of [...newest.releases, ...(older?.releases ?? [])]) {
      const prior = await db.prepare('SELECT source FROM release_notes_jobs WHERE id = ?').bind(idFor(entry)).first<{ source: string | null }>();
      const recorded: ReleaseSource | null = prior?.source ? JSON.parse(prior.source) : null;
      if (!entry.published && recorded?.published) {
        // Keep what is known about a release whose text changed (for example, a rollback).
        entry.published = true;
        entry.publishedAt = recorded.publishedAt;
        entry.prerelease = recorded.prerelease;
        entry.backfill = recorded.backfill;
      }
      let revision = await fingerprint(JSON.stringify([entry.body, entry.published, entry.prerelease]));
      // The files and verified notes of a new release can arrive after its tag is in the feed
      if (Date.now() - Date.parse(entry.publishedAt) < FRESH_MS && !(await hasNotes(env, entry))) revision += `:${Math.floor(Date.now() / 3600_000)}`;
      await enqueue(env, entry, revision);
    }
    await older?.save();
  }
  await recoverJobs(env);
}

/** From this attempt on, a release is kept without its PR list when GitHub still doesn't answer with the comparison */
const WITHOUT_COMPARE_FROM = 3;
type IndexedProduct = ReleaseProduct & { platforms?: string[] };
async function indexRelease(env: AdminBindings, source: ReleaseSource, attempt: number) {
  const { repo, tag } = source;
  const base = github(repo);
  const githubUrl = `${base}/releases/tag/${encodeURIComponent(tag)}`;
  const compareRef = source.previousTag && releaseTag.test(source.previousTag) ? `${encodeURIComponent(source.previousTag)}...${encodeURIComponent(tag)}` : null;
  let compareUrl = compareRef ? `${base}/compare/${compareRef}` : githubUrl;
  let products: IndexedProduct[];
  let publishedAt = source.publishedAt;
  let rollbackUrl: string | undefined;
  let rollbackReason: string | undefined;
  let status = /rolled back/i.test(source.body) ? 'rolled-back' : source.prerelease ? 'superseded' : 'live';
  let warning: string | null = null;
  const pulls = async () => {
    const listed = releasePulls(repo, source.body);
    if (listed.length || !compareRef) return listed;
    try {
      const subjects = await atStage('GitHub compare patch', () => releaseSubjects(`${base}/compare/${compareRef}.patch`));
      return releasePulls(repo, subjects, true);
    } catch (error) {
      // GitHub can fail to generate a large patch before there is a body to stream.
      // Only the optional PR list depends on it. Keep the compare link and the release.
      // A limit is waited out. A 503, a timeout or a lost connection often passes, so it gets another try first.
      if (!(error instanceof ReleaseFailure) || / HTTP (403|429)$/.test(error.message)) throw error;
      if (!/ HTTP (502|504)$/.test(error.message) && attempt < WITHOUT_COMPARE_FROM) throw error;
      warning = error.message + ' (PR list unavailable)';
      return [];
    }
  };
  const blank = { summary: missing, highlights: [], migrations: [], deployed: [] };

  if (repo === 'AlUmmahNow') {
    const asset = await atStage('assets', () => releaseText(`${base}/releases/download/${encodeURIComponent(tag)}/release-notes.json`));
    if (asset !== null) {
      const parsed = await atStage('validate', () => releaseAsset.safeParse(JSON.parse(asset)));
      if (!parsed.success) throw new ReleaseFailure('validate', parsed.error);
      if (parsed.data.tag !== tag) throw new ReleaseFailure('validate', new Error());
      ({ products, publishedAt, compareUrl, rollbackUrl, rollbackReason } = parsed.data);
      status = parsed.data.status ?? status;
    } else {
      if (!source.published) return null;
      const technical = await pulls();
      products = ['site', 'admin'].map((product) => ({ ...blank, product, technical }));
    }
    products = products.map((item) => ({ ...item, ...historicalReleaseCopy(tag, item.product) }));
  } else {
    const verified = await atStage('api-videos notes', () => callVideosInternal<{ notes: AppReleaseNotes; platforms: { app: string; platform: string }[] } | null>(
      env, '/internal/app-config/releases/notes', { query: { repo, tag } },
    ));
    // The feed also lists bare tags. Every published app release carries its checksums.
    if (!verified && !source.published && !(await atStage('assets', () => releaseHasFile(repo, tag, 'SHA256SUMS.txt')))) return null;
    const groups = new Map<string, string[]>();
    for (const entry of verified?.platforms ?? []) {
      groups.set(entry.app, [...new Set([...(groups.get(entry.app) ?? []), entry.platform])]);
    }
    const technical = await pulls();
    products = [...(groups.size ? groups : new Map<string, string[]>([[repo, []]]))].map(([product, platforms]) => ({
      ...blank, product, technical, platforms, summary: verified?.notes ?? missing,
    }));
  }

  const db = env.REPORTS_DB;
  const announce = !source.backfill && status === 'live' && Date.now() - Date.parse(publishedAt) < 86_400_000;
  const statements = products.flatMap((item) => {
    const href = `/release-notes?product=${repo === 'AlUmmahNow' ? item.product : 'devices'}&repo=${repo}&app=${encodeURIComponent(item.product)}#${encodeURIComponent(tag)}`;
    const notification = db.prepare(`INSERT OR IGNORE INTO admin_notifications (event_key, category, detail, href, created_at)
      SELECT ?, 'releases', ?, ?, ? WHERE NOT EXISTS
        (SELECT 1 FROM release_notes WHERE repo = ? AND tag = ? AND product = ?)`)
      .bind(`release:${repo}:${tag}:${item.product}`, JSON.stringify({ product: item.product, repo, tag, count: item.technical.length }), href, new Date().toISOString(), repo, tag, item.product);
    const store = db.prepare(`INSERT INTO release_notes (repo, tag, product, published_at, status, payload) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (repo, tag, product) DO UPDATE SET published_at = excluded.published_at, status = excluded.status, payload = excluded.payload`)
      .bind(repo, tag, item.product, publishedAt, status, JSON.stringify({ ...item, githubUrl, compareUrl, rollbackUrl, rollbackReason, historicalBody: item.summary === missing ? source.body : undefined }));
    return announce ? [notification, store] : [store];
  });
  const results = await db.batch(statements);
  if (announce && results.some((result, index) => index % 2 === 0 && (result.meta as { changes?: number } | undefined)?.changes)) {
    await publishNotificationChange(env);
  }
  return warning;
}

/**
 * A GitHub limit is waited out: as long as GitHub asked, and at least 15 minutes, 30 minutes, then an hour, so a
 * job only gives up after hours of refusals. Anything else keeps the short backoff.
 */
function retryDelay(error: unknown, attempts: number) {
  if (!(error instanceof GitHubLimitError)) return backoffSeconds(attempts);
  const wait = Math.min(900 * 2 ** (attempts - 1), 3600);
  return Math.min(Math.max(error.retryAfter ?? 0, wait), MAX_QUEUE_DELAY_S);
}

type Batch = { queue: string; messages: readonly QueueMessageLike<Work>[] };

/**
 * Never throws: a message that a handler throws on is delivered again at once, so a database that is away for a few
 * seconds would use up every attempt before it is back. What fails here waits like any other failed attempt.
 */
export async function consumeReleaseNotes(batch: Batch, env: AdminBindings) {
  for (const message of batch.messages) {
    try {
      await consumeMessages({ queue: batch.queue, messages: [message] }, env);
    } catch (error) {
      const delaySeconds = backoffSeconds(message.attempts);
      logger.warn('[ReleaseNotes] Attempt ended early; it runs again', {
        job: message.body?.id, queue: batch.queue, attempt: message.attempts, delaySeconds, error: error instanceof Error ? error.message : String(error),
      });
      message.retry({ delaySeconds });
    }
  }
}

async function consumeMessages(batch: Batch, env: AdminBindings) {
  for (const message of batch.messages) {
    const work = message.body;
    if (!work?.id || !work.revision) {
      message.ack();
      continue;
    }
    const job = await env.REPORTS_DB.prepare('SELECT * FROM release_notes_jobs WHERE id = ? AND revision = ?').bind(work.id, work.revision).first<Job>();
    if (!job || job.state === 'succeeded') {
      message.ack();
      continue;
    }
    if (batch.queue.startsWith(queueName + '-dlq')) {
      // Its row was never written to: the only step before that is the database, so every delivery failed there.
      // (What the log has then is of an earlier run.)
      const unrecorded = job.attempt === 0;
      const attempt = unrecorded ? DELIVERIES : job.attempt;
      const history = unrecorded ? { results: [] } : await env.REPORTS_DB.prepare(`SELECT attempt, reason FROM release_notes_job_log
        WHERE job_id = ?1 AND state = 'retrying' AND seq > COALESCE((SELECT MAX(seq) FROM release_notes_job_log
          WHERE job_id = ?1 AND state = 'running' AND attempt = 1), 0)
        ORDER BY seq DESC LIMIT 5`).bind(job.id).all<{ attempt: number; reason: string | null }>();
      const attempts = history.results.reverse().map(row => `${row.attempt} ${safeReleaseReason(row.reason)}`);
      const reason = unrecorded ? 'db Error' : safeReleaseReason(job.reason);
      const summary = attempts.length ? attempts.join(', ') : `${attempt} ${reason}`;
      await logState(env, work, 'failed', attempt, reason);
      const occurredAt = new Date().toISOString();
      const event = scrubEvent({
        app: 'admin-api', kind: 'action', ref: newErrorRef(),
        message: `Release indexing attempts: ${summary}`, extra: { attempts: summary },
        environment: env.ENVIRONMENT, occurredAt,
        action: {
          key: actionKey(job.id), title: 'Release notes could not be indexed', source: 'dlq', version: occurredAt,
          itemId: job.id, itemType: 'release-notes', itemUrl: `/release-notes?job=${encodeURIComponent(job.id)}`,
          retry: { kind: 'builtin', handler: 'release-notes-index', args: { id: job.id } },
        },
      });
      if (event) {
        const { ingestAndAlert } = await import('../endpoints/errors/ErrorsIngest');
        await ingestAndAlert(env, [event]);
      }
      message.ack();
      continue;
    }
    try {
      await logState(env, work, 'running', message.attempts);
      const warning = job.source
        ? await indexRelease(env, await atStage('validate', () => JSON.parse(job.source!) as ReleaseSource), message.attempts)
        : await discover(env);
      await logState(env, work, 'succeeded', message.attempts, warning || null);
      const now = new Date();
      await resolveActionItems(env.REPORTS_DB, env.ENVIRONMENT || 'development', [{ key: actionKey(job.id), version: now.toISOString() }], now);
      message.ack();
    } catch (error) {
      const reason = (error instanceof ReleaseFailure ? error : new ReleaseFailure('db', error)).message;
      logger.warn('[ReleaseNotes] Index attempt failed', { attempt: message.attempts, reason });
      const delaySeconds = retryDelay(error instanceof ReleaseFailure ? error.cause : error, message.attempts);
      try {
        await logState(env, work, 'retrying', message.attempts, reason, new Date(Date.now() + delaySeconds * 1000).toISOString());
      } catch (failure) {
        // The wait matters more than its record
        logger.warn('[ReleaseNotes] Attempt not recorded', { job: work.id, attempt: message.attempts, error: failure instanceof Error ? failure.message : String(failure) });
      }
      message.retry({ delaySeconds });
    }
  }
}
