import { newErrorRef, scrubEvent, type AppReleaseNotes } from '@al-ummah/shared-types';
import type { AdminBindings } from '../base/types';
import { publishNotificationChange } from './admin-notifications';
import { backoffSeconds, type QueueMessageLike } from './contact-mail-queue';
import { callVideosInternal } from './processing/videosProcessing';
import { resolveActionItems } from './errors-store';
import legacy from './release-notes-legacy';
import { historicalReleaseCopy } from './release-notes-history';
import { logger } from './logger';
import { github, parseReleaseFeed, releaseAsset, releasePulls, releaseRepos, releaseTag, releaseText, type ReleaseRepo, type ReleaseSource, type ReleaseProduct } from './release-notes-source';

const queueName = 'al-ummah-now-release-notes';
export const isReleaseNotesQueue = (name: string) => name === queueName || name.startsWith(queueName + '-');
const missing = { en: 'Summary not written', ar: 'لم يُكتب الملخص بعد' };
const scan = 'scan';
const idFor = (source: ReleaseSource) => `${source.repo}:${source.tag}`;
const actionKey = (id: string) => `release-notes:${id}`;
type Work = { id: string; revision: string };
type Job = { id: string; revision: string; state: string; attempt: number; reason: string | null; source: string | null };

async function logState(env: AdminBindings, job: Work, state: string, attempt: number, reason: string | null = null) {
  const db = env.REPORTS_DB;
  const now = new Date().toISOString();
  await db.batch([
    db.prepare('UPDATE release_notes_jobs SET state = ?, attempt = ?, reason = ?, updated_at = ? WHERE id = ? AND revision = ?')
      .bind(state, attempt, reason, now, job.id, job.revision),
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
      state = 'queued', attempt = 0, reason = NULL, updated_at = excluded.updated_at
    WHERE ((release_notes_jobs.revision <> excluded.revision OR ?)
      AND release_notes_jobs.state IN ('failed', 'succeeded'))
      OR (release_notes_jobs.state IN ('queued', 'running', 'retrying') AND release_notes_jobs.updated_at < ?)
    RETURNING id`)
    .bind(id, source?.repo ?? null, source?.tag ?? null, revision, source ? JSON.stringify(source) : null, now, Number(force),
      new Date(Date.now() - 30 * 60_000).toISOString()).first<{ id: string }>();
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
    const body = await releaseText(`${github(repo)}/releases.atom`);
    const candidates = new Map((body === null ? [] : parseReleaseFeed(repo, body)).map((entry) => [entry.tag, entry]));
    const cursor = await db.prepare('SELECT page FROM release_notes_backfill WHERE repo = ?').bind(repo).first<{ page: number }>();
    const page = cursor?.page ?? 1;
    let next = page;
    if (page > 0) {
      // The Atom feed also includes bare tags and ignores pagination. The public,
      // anonymous releases list confirms publication and fills in historical pages.
      const json = await releaseText(`https://api.github.com/repos/Al-Ummah-Now/${repo}/releases?per_page=20&page=${page}`, 3_000_000);
      type Historical = { tag_name: string; published_at: string | null; body: string | null; prerelease: boolean };
      const releases = JSON.parse(json ?? '[]') as Historical[];
      if (!Array.isArray(releases)) throw new Error('GitHub returned an invalid history page');
      for (const [index, item] of releases.entries()) {
        if (!item.published_at || !releaseTag.test(item.tag_name) || item.tag_name === 'update-keys') continue;
        const current = candidates.get(item.tag_name);
        candidates.set(item.tag_name, {
          repo, tag: item.tag_name, publishedAt: item.published_at, body: (item.body ?? '').slice(0, 80_000),
          previousTag: releases[index + 1]?.tag_name ?? current?.previousTag,
          backfill: !current, published: true, prerelease: item.prerelease,
        });
      }
      next = releases.length < 20 ? 0 : page + 1;
    }

    for (const entry of candidates.values()) {
      const prior = await db.prepare('SELECT source FROM release_notes_jobs WHERE id = ?').bind(idFor(entry)).first<{ source: string | null }>();
      const recorded: ReleaseSource | null = prior?.source ? JSON.parse(prior.source) : null;
      if (!entry.published && recorded?.published) {
        // A release may have changed since backfill (for example, a rollback).
        // Keep its known publication time and prerelease flag from the history.
        entry.published = true;
        entry.publishedAt = recorded.publishedAt;
        entry.prerelease = recorded.prerelease;
        entry.backfill = recorded.backfill;
      }
      const revision = await fingerprint(JSON.stringify([entry.body, entry.published, entry.prerelease]));
      await enqueue(env, entry, revision);
    }
    if (page > 0) {
      await db.prepare(`INSERT INTO release_notes_backfill (repo, page) VALUES (?, ?)
        ON CONFLICT (repo) DO UPDATE SET page = excluded.page`).bind(repo, next).run();
    }
  }
}

type IndexedProduct = ReleaseProduct & { platforms?: string[] };
async function indexRelease(env: AdminBindings, source: ReleaseSource) {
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
  const blank = { summary: missing, highlights: [], migrations: [], deployed: [] };

  if (repo === 'AlUmmahNow') {
    const asset = await releaseText(`${base}/releases/download/${encodeURIComponent(tag)}/release-notes.json`);
    if (asset !== null) {
      const parsed = releaseAsset.safeParse(JSON.parse(asset));
      if (!parsed.success || parsed.data.tag !== tag) throw new Error('Release notes asset does not match the schema or tag');
      ({ products, publishedAt, compareUrl, rollbackUrl, rollbackReason } = parsed.data);
      status = parsed.data.status ?? status;
    } else {
      if (!source.published) return;
      let technical = releasePulls(repo, source.body);
      if (!technical.length && compareRef) technical = releasePulls(repo, await releaseText(`${base}/compare/${compareRef}.patch`, 4_000_000) ?? '', true);
      products = ['site', 'admin'].map((product) => ({ ...blank, product, technical }));
    }
    products = products.map((item) => ({ ...item, ...historicalReleaseCopy(tag, item.product) }));
  } else {
    const verified = await callVideosInternal<{ notes: AppReleaseNotes; platforms: { app: string; platform: string }[] } | null>(
      env, '/internal/app-config/releases/notes', { query: { repo, tag } },
    );
    if (!verified && !source.published) return;
    const groups = new Map<string, string[]>();
    for (const entry of verified?.platforms ?? []) {
      groups.set(entry.app, [...new Set([...(groups.get(entry.app) ?? []), entry.platform])]);
    }
    let technical = releasePulls(repo, source.body);
    if (!technical.length && compareRef) technical = releasePulls(repo, await releaseText(`${base}/compare/${compareRef}.patch`, 4_000_000) ?? '', true);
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
}

export async function consumeReleaseNotes(batch: { queue: string; messages: readonly QueueMessageLike<Work>[] }, env: AdminBindings) {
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
      const reason = job.reason ?? 'The job reached its retry limit';
      await logState(env, work, 'failed', job.attempt, reason);
      const occurredAt = new Date().toISOString();
      const event = scrubEvent({
        app: 'admin-api', kind: 'action', ref: newErrorRef(),
        message: 'A release could not be indexed. See the job logs for details.',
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
      if (job.source) await indexRelease(env, JSON.parse(job.source) as ReleaseSource);
      else await discover(env);
      await logState(env, work, 'succeeded', message.attempts);
      const now = new Date();
      await resolveActionItems(env.REPORTS_DB, env.ENVIRONMENT || 'development', [{ key: actionKey(job.id), version: now.toISOString() }], now);
      message.ack();
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 250) : 'Indexing failed';
      logger.warn('[ReleaseNotes] Index attempt failed', { jobId: job.id, attempt: message.attempts, error });
      await logState(env, work, 'retrying', message.attempts, reason);
      message.retry({ delaySeconds: backoffSeconds(message.attempts) });
    }
  }
}
