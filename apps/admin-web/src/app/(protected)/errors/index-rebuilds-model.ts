/**
 * What the Errors page's Index rebuilds section says about each index (super admins): its name and what
 * reads it, its last run (who started it, when, the result or why it failed), live progress while it runs,
 * and where its job is. Framework-free, so the tests read it as the page does.
 */
import type { AdminJob } from '@/lib/api/content-types';
import type { IndexRebuildKind } from '@/lib/api/types';
import type { MessageKey, TranslateParams } from '@/i18n/translate';

/** The admin list counts job's phases (api-videos lib/admin/adminListIndexes.ts), in order. */
export const ADMIN_LISTS_PHASES = ['videos-count', 'profiles', 'channel-owners', 'video-owners', 'tiers', 'limit-hitters', 'existing-rows', 'posts', 'finish'] as const;

const PHASE_LABEL: Record<(typeof ADMIN_LISTS_PHASES)[number], MessageKey> = {
  'videos-count': 'errorsPage.rebuildsPhaseVideosCount',
  profiles: 'errorsPage.rebuildsPhaseProfiles',
  'channel-owners': 'errorsPage.rebuildsPhaseChannelOwners',
  'video-owners': 'errorsPage.rebuildsPhaseVideoOwners',
  tiers: 'errorsPage.rebuildsPhaseTiers',
  'limit-hitters': 'errorsPage.rebuildsPhaseLimitHitters',
  'existing-rows': 'errorsPage.rebuildsPhaseExistingRows',
  posts: 'errorsPage.rebuildsPhasePosts',
  finish: 'errorsPage.rebuildsPhaseFinish',
};

/** The index's name (the same names as "Index out of sync" and "Search index out of sync"). */
export const REBUILD_KIND_LABEL: Record<IndexRebuildKind, MessageKey> = {
  'admin-lists': 'errorsPage.rebuildsKindAdminLists',
  video: 'errorsPage.indexKindVideo',
  channel: 'errorsPage.indexKindChannel',
  profile: 'errorsPage.indexKindProfile',
  playlist: 'errorsPage.indexKindPlaylist',
  stream: 'errorsPage.indexKindStream',
  'search:video': 'errorsPage.searchKindVideo',
  'search:channel': 'errorsPage.searchKindChannel',
  'search:playlist': 'errorsPage.searchKindPlaylist',
  'search:post': 'errorsPage.searchKindPost',
};

/** What reads the index, in one line. */
export const REBUILD_KIND_ABOUT: Record<IndexRebuildKind, MessageKey> = {
  'admin-lists': 'errorsPage.rebuildsAboutAdminLists',
  video: 'errorsPage.rebuildsAboutVideo',
  channel: 'errorsPage.rebuildsAboutChannel',
  profile: 'errorsPage.rebuildsAboutProfile',
  playlist: 'errorsPage.rebuildsAboutPlaylist',
  stream: 'errorsPage.rebuildsAboutStream',
  'search:video': 'errorsPage.rebuildsAboutSearchVideo',
  'search:channel': 'errorsPage.rebuildsAboutSearchChannel',
  'search:playlist': 'errorsPage.rebuildsAboutSearchPlaylist',
  'search:post': 'errorsPage.rebuildsAboutSearchPost',
};

export function isActiveRebuild(job: Pick<AdminJob, 'status'> | null): boolean {
  return !!job && (job.status === 'queued' || job.status === 'running' || job.status === 'retrying');
}

/** The flag a check raised: "Not filled yet" for the admin list counts, "Out of sync" for any other index. */
export function flagLabel(kind: IndexRebuildKind): MessageKey {
  return kind === 'admin-lists' ? 'errorsPage.rebuildsFlagNotFilled' : 'errorsPage.rebuildsFlagOutOfSync';
}

/** Who started the run: the weekly maintenance runs as 'system'; anyone else is an admin. */
export function startedBy(job: Pick<AdminJob, 'actorId'>): MessageKey {
  return job.actorId === 'system' ? 'errorsPage.rebuildsByMaintenance' : 'errorsPage.rebuildsByAdmin';
}

const n = (v: unknown) => Math.max(0, Math.floor(Number(v) || 0));

/**
 * The run's figures as a sentence: live progress while it runs, the result once it is done, null when it
 * has nothing to report (queued and not started, cancelled before a step). A step's figures are in its
 * params while it runs and in its result once done.
 */
export function runSummary(kind: IndexRebuildKind, job: Pick<AdminJob, 'status' | 'params' | 'result'>): { key: MessageKey; params: TranslateParams } | null {
  const active = isActiveRebuild(job);
  if (!active && job.status !== 'succeeded') return null;
  const source = { ...(job.params ?? {}), ...(job.result ?? {}) } as Record<string, unknown>;
  if (kind === 'admin-lists') {
    if (active) {
      const raw = String(source.phase ?? 'videos-count');
      const phase = (ADMIN_LISTS_PHASES as readonly string[]).includes(raw) ? (raw as (typeof ADMIN_LISTS_PHASES)[number]) : 'videos-count';
      return { key: 'errorsPage.rebuildsListsProgress', params: { step: ADMIN_LISTS_PHASES.indexOf(phase) + 1, steps: ADMIN_LISTS_PHASES.length, phase: PHASE_LABEL[phase], users: n(source.users), posts: n(source.posts) } };
    }
    return { key: 'errorsPage.rebuildsListsResult', params: { users: n(source.users), posts: n(source.posts), videos: n(source.visibleVideos) } };
  }
  const scanned = n(source.scanned);
  const pages = n(source.pages);
  if (active && scanned === 0 && pages === 0) return null;
  return { key: active ? 'errorsPage.rebuildsProgress' : 'errorsPage.rebuildsResult', params: { scanned, pages } };
}

/** The phase label is a message key of its own: translate it before it goes into the sentence. */
export function summaryParams(summary: { params: TranslateParams }, t: (key: MessageKey) => string): TranslateParams {
  const { phase, ...rest } = summary.params;
  return typeof phase === 'string' ? { ...rest, phase: t(phase as MessageKey) } : rest;
}

/** Operations › Jobs filtered to this index's runs (each with its log). */
export function rebuildJobsHref(job: Pick<AdminJob, 'kind' | 'targetKind' | 'targetId'>): string {
  return `/operations/jobs?${new URLSearchParams({ status: 'all', kind: job.kind, targetKind: job.targetKind, targetId: job.targetId }).toString()}`;
}
