/**
 * Pure helpers for admin jobs (no React, no server actions), shared by the
 * jobs UI and its tests.
 */
import { ADMIN_CONTENT_PERMISSIONS, ADMIN_JOB_PERMISSIONS, ADMIN_JOB_UNCANCELLABLE_KINDS, ERASED_USER_ID, isSuperAdminActionJob, type AdminContentPermission, type AdminJob, type AdminJobLogEntry } from '@al-ummah/shared-types';
import type { MessageKey } from '@/i18n/translate';
import type { ChipTone } from './parts';
import { settingHref } from '@/components/settings/anchor';
import { OTHER_RUN_NOTE } from '@al-ummah/shared-types';

const ACTIVE = new Set(['queued', 'running', 'retrying']);

export const isActiveJob = (job: Pick<AdminJob, 'status'>) => ACTIVE.has(job.status);

export function jobTone(status: AdminJob['status']): ChipTone {
  if (status === 'failed') return 'bad';
  if (status === 'retrying') return 'warn';
  if (status === 'succeeded') return 'good';
  if (status === 'cancelled') return 'neutral';
  return 'info';
}

/** Retry: a failed job, or one an admin cancelled. */
export const canRetryStatus = (job: Pick<AdminJob, 'status'>) => job.status === 'failed' || job.status === 'cancelled';
/** Cancel: a job that has not finished. */
export const canCancelStatus = (job: Pick<AdminJob, 'status' | 'kind'>) => ACTIVE.has(job.status) && !(ADMIN_JOB_UNCANCELLABLE_KINDS as readonly string[]).includes(job.kind);

/**
 * A job's error in plain words: what kind of problem it was, from the raw message the job stored. The
 * raw message stays available as the technical detail. Ordered from the most specific pattern.
 */
const ERROR_WORDS: Array<[RegExp, MessageKey]> = [
  [/^hidden$/, 'jobs.errorWords.hidden'],
  // A content check the job ran (the admin guide's copy from the wiki): its problems may say "missing" or
  // "not found", which is not something deleted or moved
  [/failed (its|the) check/i, 'jobs.errorWords.check'],
  [/could not queue the job/i, 'jobs.errorWords.queue'],
  [/no handler for/i, 'jobs.errorWords.noHandler'],
  [/is not bound|binding/i, 'jobs.errorWords.binding'],
  [/time(d)? ?out|timeout|deadline|ETIMEDOUT/i, 'jobs.errorWords.timeout'],
  [/bunny/i, 'jobs.errorWords.bunny'],
  [/\b(401|403)\b|forbidden|unauthori[sz]ed|permission|denied/i, 'jobs.errorWords.denied'],
  [/not found|\b404\b|no such|missing|gone|deleted/i, 'jobs.errorWords.notFound'],
  [/\bD1\b|sqlite|database|constraint/i, 'jobs.errorWords.database'],
  [/\bR2\b|bucket|object storage/i, 'jobs.errorWords.storage'],
  [/fetch failed|network|ECONN|socket|\b5\d\d\b|unavailable|bad gateway|internal (server )?error/i, 'jobs.errorWords.service'],
];

export function jobErrorWords(error: string): MessageKey {
  for (const [pattern, key] of ERROR_WORDS) if (pattern.test(error)) return key;
  return 'jobs.errorWords.other';
}

/** When a job that waits for another run of itself goes on at the latest; null for any other note or error. */
export function otherRunUntil(error: string | null | undefined): string | null {
  if (!error?.startsWith(OTHER_RUN_NOTE)) return null;
  const until = error.slice(OTHER_RUN_NOTE.length);
  return Number.isNaN(Date.parse(until)) ? null : until;
}

/** The message key of a job log line (placeholders: attempt, max, wait). */
export function logLineKey(entry: Pick<AdminJobLogEntry, 'event' | 'retried' | 'error'>): MessageKey {
  if (entry.event === 'waiting' && otherRunUntil(entry.error)) return 'jobs.log.waitingOtherRun';
  if (entry.event === 'queued') return entry.retried ? 'jobs.log.retried' : 'jobs.log.queued';
  return `jobs.log.${entry.event}` as MessageKey;
}

/**
 * Retry and Cancel re-run or stop the action, so they need that action's permissions; the kinds only super admins
 * may act on (SUPER_ADMIN_ACTION_JOB_KINDS, the same rule admin-api enforces) need every content permission, which
 * only the super admin role holds.
 */
export function canRetryJob(job: Pick<AdminJob, 'kind'>, permissions: readonly AdminContentPermission[]): boolean {
  if (isSuperAdminActionJob(job.kind) && !ADMIN_CONTENT_PERMISSIONS.every((p) => permissions.includes(p))) return false;
  const needed = ADMIN_JOB_PERMISSIONS[job.kind] ?? ['content:delete'];
  return needed.every((p) => permissions.includes(p));
}

/**
 * Jobs that always cover the whole site. Their stored target id is a fixed code name ('image-owners', 'help-sync'),
 * never a channel, a video or a user, so it is not shown as one.
 */
const SITE_WIDE_KINDS: ReadonlySet<AdminJob['kind']> = new Set<AdminJob['kind']>([
  'images.index-owners',
  'images.write-anew',
  'profiles.restore-legacy',
  'profiles.repair-emails',
  'videos.repair-thumbnails',
  'captions.finish-changes',
  'captions.recover-transcripts',
  'processing.retry-all',
  'discovery.rank',
  'search.rebuild-ownership',
  'search.rebuild-admin-lists',
  'search.reconcile',
  'search.repair-objects',
  'live.purge-streams',
  'media.sweep-originals',
  'analytics.lake-rebuild',
  'retention.purge-deleted',
  'help.sync',
  'jobs.retry-failed',
]);
/** A duplicate check of every channel; the others check one channel or one video. */
const ALL_DUPLICATES = new Set(['all-channels', 'reconcile']);

type JobTarget = Pick<AdminJob, 'targetKind' | 'targetId'> & Partial<Pick<AdminJob, 'kind'>>;

/**
 * What a job is about, for people: the words, and the id only when it is a real one. A site-wide job says
 * "Whole site"; its code name stays in the job's stored record.
 */
export function jobTargetLabel(job: JobTarget): { label: MessageKey; id: string | null } {
  if ((job.kind && SITE_WIDE_KINDS.has(job.kind)) || (job.targetKind === 'duplicates' && ALL_DUPLICATES.has(job.targetId))) return { label: 'jobs.targets.site', id: null };
  // The files of an account that is gone: the id left behind stands for every erased account
  if (job.targetKind === 'user' && job.targetId === ERASED_USER_ID) return { label: 'jobs.targets.erased', id: null };
  // A creator's check of the channels they manage
  if (job.targetKind === 'duplicates' && job.targetId === 'managed') return { label: 'jobs.targets.duplicates', id: null };
  return { label: `jobs.targets.${job.targetKind}` as MessageKey, id: job.targetId };
}

/** Where a job's target lives. Jobs spanning many targets open their own page. */
export function jobTargetHref(job: JobTarget): string {
  // The legacy profile restore covers many profiles: it lives on its own page
  if (job.kind === 'profiles.restore-legacy') return '/legacy-profiles';
  // Profile emails cover every profile: they have their own page
  if (job.kind === 'profiles.repair-emails') return '/profile-emails';
  // The thumbnail shape check spans many videos: it opens Media pipeline › Thumbnails
  if (job.kind === 'videos.repair-thumbnails') return '/media/thumbnails';
  // Retry all in a Processing filter spans many videos: it opens Media pipeline › Processing
  if (job.kind === 'processing.retry-all') return '/media/processing';
  // The index rebuild covers a whole bucket: its flag lives on the Errors page
  if (job.kind === 'search.rebuild-ownership' || job.kind === 'search.rebuild-admin-lists' || job.kind === 'search.reconcile' || job.kind === 'search.repair-objects') return '/errors';
  // The discovery ranking covers the whole site: its page is Discovery
  if (job.kind === 'discovery.rank') return '/discovery';
  // The help sync copies the whole admin guide: its page is the guide
  if (job.kind === 'help.sync') return '/help';
  // The retention purge covers the whole site: its progress shows under Platform settings › Retention
  if (job.kind === 'retention.purge-deleted') return settingHref('platform-retention');
  // The lake rebuild, the live purge and unfinished caption changes cover the whole site: they stay on the jobs list
  // So does "Retry all failed": it covers the failed jobs listed there
  if (job.kind === 'analytics.lake-rebuild' || job.kind === 'live.purge-streams' || job.kind === 'captions.finish-changes' || job.kind === 'captions.recover-transcripts' || job.kind === 'media.sweep-originals' || job.kind === 'jobs.retry-failed' || job.kind === 'images.index-owners' || job.kind === 'images.write-anew') return '/operations/jobs';
  if (job.targetKind === 'duplicates') return '/videos/duplicates';
  // Payments and creator support have no page for one item
  if (job.targetKind === 'billing' || job.targetKind === 'support') return '/payments';
  if (job.targetKind === 'user' && job.targetId === ERASED_USER_ID) return '/operations/jobs';
  const base = job.targetKind === 'channel' ? '/channels' : job.targetKind === 'video' ? '/videos' : '/users';
  return `${base}/${encodeURIComponent(job.targetId)}`;
}

/** How many images the image index job has read so far; null for every other job, and before its first step. */
export function imagesIndexed(job: Pick<AdminJob, 'kind' | 'result'>): number | null {
  const count = job.kind === 'images.index-owners' ? job.result?.indexed : null;
  return typeof count === 'number' ? count : null;
}

/** How far the job over the stored pictures is: how many it read, and how many of them it wrote anew; null for every other job, and before its first step. */
export function picturesChecked(job: Pick<AdminJob, 'kind' | 'result'>): { checked: number; written: number } | null {
  const { checked, written } = (job.kind === 'images.write-anew' && job.result) || {};
  return typeof checked === 'number' && typeof written === 'number' ? { checked, written } : null;
}

export interface TranscriptLine {
  key: MessageKey;
  count?: number;
}

/**
 * What the lost transcripts job has to say so far, as message keys and counts, one per line; empty for every
 * other job and for a result without the counts. It keeps its counts while it waits for its second look, so
 * they are final only once it has ended. Only a job that succeeded may say that nothing was needed.
 */
export function transcriptLines(job: { kind: string; status: string; result?: unknown }, active = ACTIVE.has(job.status)): TranscriptLine[] {
  if (job.kind !== 'captions.recover-transcripts') return [];
  const { recovered, gone } = (job.result ?? {}) as { recovered?: unknown; gone?: unknown };
  if (typeof recovered !== 'number' || typeof gone !== 'number') return active ? [{ key: 'jobs.transcripts.looking' }] : [];
  if (recovered === 0 && gone === 0) return active ? [{ key: 'jobs.transcripts.looking' }] : job.status === 'succeeded' ? [{ key: 'jobs.transcripts.none' }] : [];
  return [...(active ? [{ key: 'jobs.transcripts.soFar' as const }] : []), { key: 'jobs.transcripts.sent', count: recovered }, { key: 'jobs.transcripts.gone', count: gone }];
}
