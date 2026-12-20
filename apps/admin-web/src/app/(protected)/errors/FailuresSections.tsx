import Link from '@/components/AppLink';
import { TablePager } from '@/components/list/TablePager';
import { fillNodes } from '@/components/audit/fill';
import { LocalTime } from '@/components/LocalTime';
import { getIndexRebuilds, getProcessingErrors, listContactMessages, listFlaggedVideoFormats } from '@/lib/api/admin';
import type { ContactListResponse, FlaggedVideoList, IndexRebuildState, ProcessingErrorsResponse } from '@/lib/api/types';
import { canUseContactInbox, canUseProcessing, isSuperAdmin } from '@/lib/roles';
import type { getI18n } from '@/i18n/server';
import { formatNumber, translateDynamic } from '@/i18n/translate';
import { cardClass, linkClass } from '@/components/ui';
import { getContentPermissions, listJobs } from '@/lib/api/content';
import type { AdminContentPermission, AdminJob } from '@/lib/api/content-types';
import { JobsTable } from '@/components/content/jobs';
import type { VideoFailure } from '@al-ummah/shared-types';
import { HelpCard } from '@/components/help/HelpCard';
import { tryVideoFailures } from '@/lib/api/failures';
import { failureIds } from '@/lib/video-failure';
import { FailureWhy } from '@/components/content/failure';
import { ISSUE_LABEL, ourStatusLabel } from '../media/processing/labels';
import { DEAD_LETTERS_PAGE_SIZE, jobProgress, repairHref, thumbnailFixHref, type ErrorListFilters } from './filters';
import { SectionLoadError } from '@/components/SectionLoadError';
import { loadErrorsSection } from './load-section';
import { IndexRebuildButton } from './IndexRebuildButton';
import { IndexRepairRetryButton } from './IndexRepairRetryButton';
import { IndexRebuilds } from './IndexRebuilds';
import { JOB_STATUS_LABEL, isJobActive } from '@/lib/admin-jobs';
import type { MessageKey } from '@/i18n/translate';
import { CellTime, CellValue } from '@/components/list/Cell';

/** Label of each ownership index kind (Errors page, "Index out of sync"). */
export const INDEX_KIND_LABEL: Record<'video' | 'channel' | 'profile' | 'playlist' | 'stream', MessageKey> = {
  video: 'errorsPage.indexKindVideo',
  channel: 'errorsPage.indexKindChannel',
  profile: 'errorsPage.indexKindProfile',
  playlist: 'errorsPage.indexKindPlaylist',
  stream: 'errorsPage.indexKindStream',
};

/** Label of each search table (Errors page, "Search index out of sync", repairs, maintenance). */
export const SEARCH_ENTITY_LABEL: Record<'video' | 'channel' | 'playlist' | 'post', MessageKey> = {
  video: 'errorsPage.searchKindVideo',
  channel: 'errorsPage.searchKindChannel',
  playlist: 'errorsPage.searchKindPlaylist',
  post: 'errorsPage.searchKindPost',
};

/** Why a repair was recorded. */
const REPAIR_REASON_LABEL: Partial<Record<string, MessageKey>> = {
  'ownership-write': 'errorsPage.repairReasonOwnershipWrite',
  'search-write': 'errorsPage.repairReasonSearchWrite',
  reread: 'errorsPage.repairReasonReread',
  'pass-unreadable': 'errorsPage.repairReasonUnreadable',
  'pass-refused': 'errorsPage.repairReasonRefused',
  'queue-dead-letter': 'errorsPage.repairReasonDeadLetter',
  moderation: 'errorsPage.repairReasonModeration',
  'views-sync': 'errorsPage.repairReasonViewsSync',
};

/** Label of an index named by the API: an ownership kind, or `search:<entity>`. */
function indexLabel(t: Awaited<ReturnType<typeof getI18n>>['t'], index: string): string {
  if (index.startsWith('search:')) {
    const entity = index.slice('search:'.length) as keyof typeof SEARCH_ENTITY_LABEL;
    return SEARCH_ENTITY_LABEL[entity] ? t(SEARCH_ENTITY_LABEL[entity]) : index;
  }
  const kind = index as keyof typeof INDEX_KIND_LABEL;
  return INDEX_KIND_LABEL[kind] ? t(INDEX_KIND_LABEL[kind]) : index;
}

/** Label of a repair's entity (profiles are only in the admin lists index). */
function repairEntityLabel(t: Awaited<ReturnType<typeof getI18n>>['t'], entity: string): string {
  if (entity === 'profile') return t('errorsPage.indexKindProfile');
  if (entity === 'stream') return t('errorsPage.indexKindStream');
  return indexLabel(t, `search:${entity}`);
}


const thClass = 'text-start px-4 py-3 text-fg-muted font-medium whitespace-nowrap';
const tdClass = 'px-4 py-3 align-top text-sm';

export interface Failures {
  canProcess: boolean;
  canReadContact: boolean;
  /** Failed or flagged uploads and dead-lettered processing checks (videos:processing); null when it could not load */
  data: ProcessingErrorsResponse | null;
  /** Why those videos failed and what to do, by id */
  videoFailures: Readonly<Record<string, VideoFailure>> | null;
  /** Contact us emails that failed after the mail queue's retries (contact inbox roles) */
  contactFailed: ContactListResponse | null;
  /** Videos Bunny cannot describe (no length or size): a Short/video decision is needed (videos:format, admins) */
  formatFlagged: FlaggedVideoList | null;
  /** Admin jobs (channel/video/user deletes, cascades, transfers, moves) that failed after retries; null when they could not load */
  failedJobs: AdminJob[] | null;
  jobPermissions: AdminContentPermission[];
  /** Index rebuilds (super admins): every index's latest rebuild; null when it could not load, undefined for other roles */
  indexRebuilds?: IndexRebuildState[] | null;
}

/** Loads what the role may see. Never throws: a failed load shows its own notice. */
export async function loadFailures(role: string | undefined, deadLetterPage: number, deadLetterPageSize: number = DEAD_LETTERS_PAGE_SIZE): Promise<Failures> {
  const canProcess = canUseProcessing(role);
  const canReadContact = canUseContactInbox(role);
  const offset = (deadLetterPage - 1) * deadLetterPageSize;
  const canRebuild = isSuperAdmin(role);
  const [data, contactFailed, formatFlagged, jobs, rebuilds] = await Promise.all([
    canProcess ? loadErrorsSection('processing failures', () => getProcessingErrors(deadLetterPageSize, offset)) : null,
    canReadContact ? loadErrorsSection('contact mail failures', () => listContactMessages({ status: 'send_failed', limit: 20 })) : null,
    canProcess ? loadErrorsSection('unclassified videos', () => listFlaggedVideoFormats(20, 0)) : null,
    canProcess ? loadErrorsSection('failed admin jobs', () => Promise.all([listJobs({ status: 'failed', limit: 20 }), getContentPermissions()])) : null,
    canRebuild
      ? loadErrorsSection('index rebuilds', async () => {
          const result = await getIndexRebuilds();
          if (!result.ok) throw new Error(`index rebuilds: ${result.status}`);
          return result.data.items;
        })
      : undefined,
  ]);
  const ids = failureIds((data?.videos ?? []).map((v) => ({ id: v.id, failed: true })));
  const videoFailures = ids.length ? await tryVideoFailures(ids) : {};
  return { canProcess, canReadContact, data, videoFailures, contactFailed, formatFlagged, failedJobs: jobs?.[0] ?? null, jobPermissions: jobs?.[1] ?? [], ...(canRebuild ? { indexRebuilds: rebuilds ?? null } : {}) };
}

/** True when any section has something for an admin to do. */
export function hasFailures(f: Failures): boolean {
  return !!(
    f.data?.videos.length ||
    f.data?.deadLetters.length ||
    f.data?.erasureDeadLetters?.length ||
    f.data?.thumbnailRuns?.length ||
    f.data?.thumbnailFlagged?.items.length ||
    f.data?.indexDrift?.length ||
    f.data?.searchDrift?.length ||
    f.data?.adminLists ||
    f.data?.indexRepairs?.failedTotal ||
    f.formatFlagged?.items.length ||
    f.contactFailed?.messages.length ||
    f.failedJobs?.length
  );
}

/**
 * Failures that need an admin outside the error groups: uploads that failed or
 * were flagged (needs re-upload, stalled) and processing checks that
 * dead-lettered after their retries (each links to Media pipeline › Processing, where
 * it can be synced, retried or marked failed), and Contact us emails that
 * failed after the mail queue's retries (each links to the message, where it
 * can be retried), account erasure steps that dead-lettered, thumbnail repair
 * runs that failed after their retries, thumbnails the daily check found of
 * another shape than their video (fixed by hand on the video page), indexes the
 * admin lists read that miss stored items (Rebuild queues the index rebuild job), search tables
 * that miss indexable items (Rebuild queues the search reconcile job), single
 * objects whose index writes failed after the repair job's retries (Retry), the
 * progress of index maintenance jobs, and admin jobs
 * (heavy content actions) that failed after their retries, with Retry.
 */
export function FailuresSections({ failures, filters, t, locale }: { failures: Failures; filters: ErrorListFilters; t: Awaited<ReturnType<typeof getI18n>>['t']; locale: Awaited<ReturnType<typeof getI18n>>['locale'] }) {
  const { canProcess, canReadContact, data, videoFailures, contactFailed, formatFlagged, failedJobs, jobPermissions, indexRebuilds } = failures;
  return (
    <>
      {canProcess && !data && <SectionLoadError testId="errors-processing-error" message={t('errorsPage.processingLoadFailed')} retry={t('common.retry')} />}

      {!!data?.indexDrift?.length && (
        <section aria-labelledby="errors-index" data-testid="errors-index-section">
          <div className="mb-3">
            <h2 id="errors-index" className="text-xl font-semibold text-fg">{t('errorsPage.indexTitle')}</h2>
            <p className="mt-1 text-sm text-fg-muted">{fillNodes(t('errorsPage.indexHint'), { when: <LocalTime value={data.indexDrift[0].at} withTime /> })}</p>
          </div>
          <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
            <table className="w-full" data-testid="errors-index">
              <caption className="sr-only">{t('errorsPage.indexCaption')}</caption>
              <thead className="border-b border-border">
                <tr>
                  <th className={thClass} scope="col">{t('errorsPage.colIndex')}</th>
                  <th className={thClass} scope="col">{t('errorsPage.colStored')}</th>
                  <th className={thClass} scope="col">{t('errorsPage.colIndexed')}</th>
                  <th className={thClass} scope="col">{t('errorsPage.colSkipped')}</th>
                  <th className={thClass} scope="col">{t('errorsPage.colUnreadable')}</th>
                  <th className={thClass} scope="col">{t('errorsPage.colExamples')}</th>
                  <th className={thClass} scope="col"><span className="sr-only">{t('errorsPage.rebuild')}</span></th>
                </tr>
              </thead>
              <tbody>
                {data.indexDrift.map((d) => (
                  <tr key={d.kind} className="border-b border-border last:border-0" data-index-kind={d.kind}>
                    <td className={tdClass}>
                      <div className="text-fg">{t(INDEX_KIND_LABEL[d.kind])}</div>
                      <div className="text-fg-muted text-xs"><CellTime value={d.at} /></div>
                    </td>
                    <td className={tdClass}><CellValue value={d.stored} /></td>
                    <td className={tdClass}><CellValue value={d.indexed} /></td>
                    <td className={tdClass}><CellValue value={d.skipped} /></td>
                    <td className={tdClass}><CellValue value={d.failed} /></td>
                    <td className={tdClass}>
                      <ul className="space-y-1">
                        {d.sampleIds.slice(0, 5).map((id) => {
                          const href = repairHref(d.kind, id);
                          return (
                            <li key={id}>
                              {href ? (
                                <Link href={href} className={linkClass}><span dir="ltr" className="text-xs">{id}</span></Link>
                              ) : (
                                <span dir="ltr" className="text-xs text-fg-muted">{id}</span>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </td>
                    <td className={tdClass}>
                      <IndexRebuildButton kind={d.kind} active={!!d.rebuild && isJobActive(d.rebuild.status)} />
                      {d.rebuild && (
                        <div className="mt-1 text-fg-muted text-xs" data-testid={`index-rebuild-status-${d.kind}`}>
                          {t('errorsPage.rebuildStatus', { status: t(JOB_STATUS_LABEL[d.rebuild.status]) })}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {!!data?.adminLists && (
        <section aria-labelledby="errors-admin-lists" data-testid="errors-admin-lists-section">
          <div className="mb-3">
            <h2 id="errors-admin-lists" className="text-xl font-semibold text-fg">{t('errorsPage.adminListsTitle')}</h2>
            <p className="mt-1 text-sm text-fg-muted">{t('errorsPage.adminListsHint')}</p>
          </div>
          <HelpCard as="div" help="errors.admin-lists" className="bg-surface border border-border rounded-lg p-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <ul className="space-y-1 text-sm text-fg" data-testid="errors-admin-lists">
              {!data.adminLists.videosCounted && <li data-admin-list="videos">{t('errorsPage.adminListsVideos')}</li>}
              {!data.adminLists.creators && <li data-admin-list="creators">{t('errorsPage.adminListsCreators')}</li>}
              {!data.adminLists.posts && <li data-admin-list="posts">{t('errorsPage.adminListsPosts')}</li>}
            </ul>
            {/* On a wide screen this column is at the card's top end: keep it clear of the "!" */}
            <div className="sm:pe-6">
              <IndexRebuildButton kind="admin-lists" active={!!data.adminLists.rebuild && isJobActive(data.adminLists.rebuild.status)} />
              {data.adminLists.rebuild && (
                <div className="mt-1 text-fg-muted text-xs" data-testid="index-rebuild-status-admin-lists">
                  {t('errorsPage.rebuildStatus', { status: t(JOB_STATUS_LABEL[data.adminLists.rebuild.status]) })}
                </div>
              )}
            </div>
          </HelpCard>
        </section>
      )}

      {!!data?.searchDrift?.length && (
        <section aria-labelledby="errors-search-index" data-testid="errors-search-index-section">
          <div className="mb-3">
            <h2 id="errors-search-index" className="text-xl font-semibold text-fg">{t('errorsPage.searchIndexTitle')}</h2>
            <p className="mt-1 text-sm text-fg-muted">{fillNodes(t('errorsPage.searchIndexHint'), { when: <LocalTime value={data.searchDrift[0].at} /> })}</p>
          </div>
          <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
            <table className="w-full" data-testid="errors-search-index">
              <caption className="sr-only">{t('errorsPage.searchIndexCaption')}</caption>
              <thead className="border-b border-border">
                <tr>
                  <th className={thClass} scope="col">{t('errorsPage.colIndex')}</th>
                  <th className={thClass} scope="col">{t('errorsPage.colExpected')}</th>
                  <th className={thClass} scope="col">{t('errorsPage.colIndexed')}</th>
                  <th className={thClass} scope="col">{t('errorsPage.colUnreadable')}</th>
                  <th className={thClass} scope="col">{t('errorsPage.colExamples')}</th>
                  <th className={thClass} scope="col"><span className="sr-only">{t('errorsPage.rebuild')}</span></th>
                </tr>
              </thead>
              <tbody>
                {data.searchDrift.map((d) => (
                  <tr key={d.entity} className="border-b border-border last:border-0" data-search-entity={d.entity}>
                    <td className={tdClass}>
                      <div className="text-fg">{t(SEARCH_ENTITY_LABEL[d.entity])}</div>
                      <div className="text-fg-muted text-xs"><CellTime value={d.at} /></div>
                    </td>
                    <td className={tdClass}><CellValue value={d.expected} /></td>
                    <td className={tdClass}><CellValue value={d.indexed} /></td>
                    <td className={tdClass}><CellValue value={d.failed} /></td>
                    <td className={tdClass}>
                      <ul className="space-y-1">
                        {d.sampleIds.slice(0, 5).map((id) => {
                          const href = repairHref(d.entity, id);
                          return (
                            <li key={id}>
                              {href ? (
                                <Link href={href} className={linkClass}><span dir="ltr" className="text-xs">{id}</span></Link>
                              ) : (
                                <span dir="ltr" className="text-xs text-fg-muted">{id}</span>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </td>
                    <td className={tdClass}>
                      <IndexRebuildButton kind={`search:${d.entity}`} active={!!d.rebuild && isJobActive(d.rebuild.status)} />
                      {d.rebuild && (
                        <div className="mt-1 text-fg-muted text-xs" data-testid={`index-rebuild-status-search-${d.entity}`}>
                          {t('errorsPage.rebuildStatus', { status: t(JOB_STATUS_LABEL[d.rebuild.status]) })}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {!!data?.indexRepairs && (data.indexRepairs.failedTotal > 0 || data.indexRepairs.pending > 0) && (
        <section aria-labelledby="errors-index-repairs" data-testid="errors-index-repairs-section">
          <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 id="errors-index-repairs" className="text-xl font-semibold text-fg">{t('errorsPage.repairsTitle')}</h2>
              <p className="mt-1 text-sm text-fg-muted">{t('errorsPage.repairsHint')}</p>
              <p className="mt-1 text-sm text-fg" data-testid="index-repairs-counts">
                {t('errorsPage.repairsCounts', { pending: data.indexRepairs.pending, failed: data.indexRepairs.failedTotal })}
                {data.indexRepairs.job && `${t('common.sep')}${t('errorsPage.repairsJobStatus', { status: t(JOB_STATUS_LABEL[data.indexRepairs.job.status]) })}`}
              </p>
            </div>
            {data.indexRepairs.failedTotal > 0 && <IndexRepairRetryButton />}
          </div>
          {data.indexRepairs.failed.length > 0 && (
            <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
              <table className="w-full" data-testid="errors-index-repairs">
                <caption className="sr-only">{t('errorsPage.repairsCaption')}</caption>
                <thead className="border-b border-border">
                  <tr>
                    <th className={thClass} scope="col">{t('errorsPage.colWhen')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colIndex')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colItem')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colAttempts')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colReason')}</th>
                    <th className={thClass} scope="col"><span className="sr-only">{t('errorsPage.repairRetry')}</span></th>
                  </tr>
                </thead>
                <tbody>
                  {data.indexRepairs.failed.map((r) => {
                    const href = repairHref(r.entity, r.id);
                    return (
                      <tr key={`${r.entity}:${r.id}`} className="border-b border-border last:border-0" data-repair={`${r.entity}:${r.id}`}>
                        <td className={tdClass}><CellTime value={new Date(r.updatedAt).toISOString()} /></td>
                        <td className={tdClass}><CellValue value={repairEntityLabel(t, r.entity)} /></td>
                        <td className={tdClass}>
                          {href ? (
                            <Link href={href} className={linkClass}><span dir="ltr" className="text-xs">{r.id}</span></Link>
                          ) : (
                            <span dir="ltr" className="text-xs text-fg">{r.id}</span>
                          )}
                        </td>
                        <td className={tdClass}><CellValue value={r.attempts} /></td>
                        <td className={tdClass}>
                          <div className="text-fg">{t(REPAIR_REASON_LABEL[r.reason] ?? 'errorsPage.repairReasonOther')}</div>
                          {r.lastError && <div className="text-fg-muted text-xs break-all" dir="ltr">{r.lastError}</div>}
                        </td>
                        <td className={tdClass}><IndexRepairRetryButton target={{ entity: r.entity, id: r.id }} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {!!data?.indexMaintenance?.some((m) => isJobActive(m.job.status)) && (
        <section aria-labelledby="errors-index-maintenance" data-testid="errors-index-maintenance-section">
          <div className="mb-3">
            <h2 id="errors-index-maintenance" className="text-xl font-semibold text-fg">{t('errorsPage.maintenanceTitle')}</h2>
            <p className="mt-1 text-sm text-fg-muted">{t('errorsPage.maintenanceHint')}</p>
          </div>
          <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
            <table className="w-full" data-testid="errors-index-maintenance">
              <caption className="sr-only">{t('errorsPage.maintenanceTitle')}</caption>
              <thead className="border-b border-border">
                <tr>
                  <th className={thClass} scope="col">{t('errorsPage.colIndex')}</th>
                  <th className={thClass} scope="col">{t('errorsPage.colStatus')}</th>
                  <th className={thClass} scope="col">{t('errorsPage.colProgress')}</th>
                  <th className={thClass} scope="col">{t('errorsPage.colUpdated')}</th>
                </tr>
              </thead>
              <tbody>
                {data.indexMaintenance.filter((m) => isJobActive(m.job.status)).map((m) => {
                  const progress = jobProgress(m.job);
                  return (
                    <tr key={m.index} className="border-b border-border last:border-0" data-maintenance-index={m.index}>
                      <td className={tdClass}><CellValue value={indexLabel(t, m.index)} /></td>
                      <td className={tdClass}><CellValue value={t(JOB_STATUS_LABEL[m.job.status])} /></td>
                      <td className={tdClass}><CellValue value={t('errorsPage.maintenanceProgress', { scanned: progress.scanned, pages: progress.pages })} /></td>
                      <td className={tdClass}><CellTime value={m.job.updatedAt} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {data && (
        <section aria-labelledby="errors-videos">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h2 id="errors-videos" className="text-xl font-semibold text-fg">{t('errorsPage.videosTitle')}</h2>
            <Link href="/media/processing?status=failed" className={linkClass}>{t('errorsPage.openProcessing')}</Link>
          </div>
          {videoFailures === null && <SectionLoadError testId="errors-video-reasons-error" message={t('errorsPage.videoReasonsLoadFailed')} retry={t('common.retry')} />}
          {data.truncated && (
            <p role="status" data-testid="errors-videos-partial" className="mb-3 rounded-lg border border-border border-s-4 border-s-warning-fg bg-surface-2 px-4 py-3 text-sm text-fg">
              {t('errorsPage.videosPartial')}
            </p>
          )}
          {data.videos.length === 0 ? (
            <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="errors-videos-empty">{t('errorsPage.videosEmpty')}</div>
          ) : (
            <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
              <table className="w-full" data-testid="errors-videos">
                <caption className="sr-only">{t('errorsPage.videosTitle')}</caption>
                <thead className="border-b border-border">
                  <tr>
                    <th className={thClass} scope="col">{t('processing.colVideoWhy')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colWhen')}</th>
                    <th className={thClass} scope="col">{t('processing.colOurs')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.videos.map((v) => {
                    const when = v.processingIssue?.at || v.dateModified;
                    return (
                      <tr key={v.id} className="border-b border-border last:border-0" data-video-id={v.id}>
                        <td className={`${tdClass} min-w-[17rem]`}>
                          <div className="font-medium text-fg"><bdi>{v.title || v.id}</bdi></div>
                          <div className="text-fg-muted text-xs"><bdi dir="ltr">{v.id}</bdi></div>
                          {videoFailures?.[v.id] ? <FailureWhy failure={videoFailures[v.id]} t={t} className="mt-2" /> : <div className="mt-1 text-fg-muted">{t('errorsPage.noReason')}</div>}
                        </td>
                        <td className={tdClass}>{when ? <CellTime value={when} /> : '—'}</td>
                        <td className={tdClass}><CellValue value={v.processingIssue ? t(ISSUE_LABEL[v.processingIssue.kind]) : ourStatusLabel(t, v.uploadStatus)} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {data.moreVideos && (
            <p className="mt-2 text-sm text-fg-muted" data-testid="errors-videos-more">{t('errorsPage.videosMore')} <Link href="/media/processing?status=stuck" className={linkClass}>{t('errorsPage.openProcessing')}</Link></p>
          )}
        </section>
      )}

      {data && (
        <section aria-labelledby="errors-dead">
          <h2 id="errors-dead" className="text-xl font-semibold text-fg mb-3">{t('errorsPage.deadTitle')}</h2>
          {data.deadLettersUnavailable ? (
            <SectionLoadError testId="errors-dead-error" message={t('errorsPage.deadLoadFailed')} retry={t('common.retry')} />
          ) : data.deadLetters.length === 0 ? (
            <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="errors-dead-empty">{t('errorsPage.deadEmpty')}</div>
          ) : (
            <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
              <table className="w-full" data-testid="errors-dead">
                <caption className="sr-only">{t('errorsPage.deadCaption')}</caption>
                <thead className="border-b border-border">
                  <tr>
                    <th className={thClass} scope="col">{t('errorsPage.colWhen')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colVideo')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colReason')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colAttempts')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.deadLetters.map((d) => (
                    <tr key={d.id} className="border-b border-border last:border-0">
                      <td className={tdClass}><CellTime value={d.receivedAt} /></td>
                      <td className={tdClass} dir="ltr"><CellValue value={d.videoId ?? '—'} /></td>
                      <td className={tdClass}><CellValue value={d.failureReason || t('errorsPage.noReason')} /></td>
                      <td className={tdClass}><CellValue value={formatNumber(d.attempts, locale)} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {data && (
        <section aria-labelledby="errors-erasure">
          <h2 id="errors-erasure" className="text-xl font-semibold text-fg mb-1">{t('errorsPage.erasureTitle')}</h2>
          <p className="text-fg-muted text-sm mb-3">{t('errorsPage.erasureHint')}</p>
          {data.erasureDeadLettersUnavailable ? (
            <SectionLoadError testId="errors-erasure-error" message={t('errorsPage.erasureLoadFailed')} retry={t('common.retry')} />
          ) : (data.erasureDeadLetters ?? []).length === 0 ? (
            <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="errors-erasure-empty">{t('errorsPage.erasureEmpty')}</div>
          ) : (
            <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
              <table className="w-full" data-testid="errors-erasure">
                <caption className="sr-only">{t('errorsPage.erasureTitle')}</caption>
                <thead className="border-b border-border">
                  <tr>
                    <th className={thClass} scope="col">{t('errorsPage.colWhen')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colAccount')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colStep')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colReason')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colAttempts')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(data.erasureDeadLetters ?? []).map((d) => (
                    <tr key={d.id} className="border-b border-border last:border-0" data-dead-letter-id={d.id}>
                      <td className={tdClass}><CellTime value={d.receivedAt} /></td>
                      <td className={tdClass}>
                        {d.userId ? (
                          <Link href={`/users/${encodeURIComponent(d.userId)}`} className={linkClass} dir="ltr">{d.userId}</Link>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className={tdClass}><CellValue value={t(d.step === 'ContactDataErase' ? 'errorsPage.stepContact' : 'errorsPage.stepAccount')} /></td>
                      <td className={`${tdClass} break-words`}><CellValue value={d.failureReason || t('errorsPage.noReason')} /></td>
                      <td className={tdClass}><CellValue value={formatNumber(d.attempts, locale)} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {data && (
        <TablePager
          table="errors.dead-letters"
          testId="dead-letter-pager"
          position={{ kind: 'page', page: filters.deadLetterPage, total: null, more: !!data.moreDeadLetters, param: 'deadLetterPage', sizeParam: 'deadLetterPageSize' }}
          pageSize={filters.deadLetterPageSize ?? DEAD_LETTERS_PAGE_SIZE}
          shown={data.deadLetters.length}
        />
      )}

      {data && (
        <section aria-labelledby="errors-thumbs">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h2 id="errors-thumbs" className="text-xl font-semibold text-fg">{t('errorsPage.thumbRunsTitle')}</h2>
            <Link href="/media/thumbnails" className={linkClass}>{t('errorsPage.openThumbnails')}</Link>
          </div>
          {(data.thumbnailRuns ?? []).length === 0 ? (
            <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="errors-thumbs-empty">{t('errorsPage.thumbRunsEmpty')}</div>
          ) : (
            <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
              <table className="w-full" data-testid="errors-thumbs">
                <caption className="sr-only">{t('errorsPage.thumbRunsCaption')}</caption>
                <thead className="border-b border-border">
                  <tr>
                    <th className={thClass} scope="col">{t('errorsPage.colWhen')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colRun')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colReason')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colAttempts')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(data.thumbnailRuns ?? []).map((r) => (
                    <tr key={r.id} className="border-b border-border last:border-0" data-run-id={r.id}>
                      <td className={tdClass}><CellTime value={r.finishedAt || r.updatedAt} /></td>
                      <td className={tdClass}>
                        <div className="text-fg">{t(r.params.dryRun === false ? 'processing.thumbsModeFix' : 'processing.thumbsModeCheck')}</div>
                        <div className="text-fg-muted text-xs" dir="ltr">{r.id}</div>
                      </td>
                      <td className={tdClass}><CellValue value={r.lastError || t('errorsPage.noReason')} /></td>
                      <td className={tdClass}><CellValue value={formatNumber(r.attempts, locale)} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {data?.thumbnailFlagged && (
        <section aria-labelledby="errors-thumb-flagged">
          <div className="mb-3">
            <h2 id="errors-thumb-flagged" className="text-xl font-semibold text-fg">{t('errorsPage.thumbFlaggedTitle')}</h2>
            <p className="mt-1 text-sm text-fg-muted">{fillNodes(t('errorsPage.thumbFlaggedHint'), { when: <LocalTime value={data.thumbnailFlagged.checkedAt} withTime /> })}</p>
          </div>
          {data.thumbnailFlagged.items.length === 0 ? (
            <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="errors-thumb-flagged-empty">{t('errorsPage.thumbFlaggedEmpty')}</div>
          ) : (
            <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
              <table className="w-full" data-testid="errors-thumb-flagged">
                <caption className="sr-only">{t('errorsPage.thumbFlaggedCaption')}</caption>
                <thead className="border-b border-border">
                  <tr>
                    <th className={thClass} scope="col">{t('errorsPage.colVideo')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colReason')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.thumbnailFlagged.items.map((item) => (
                    <tr key={item.videoId} className="border-b border-border last:border-0" data-video-id={item.videoId}>
                      <td className={tdClass}>
                        <Link href={thumbnailFixHref(item.videoId)} className={linkClass}>
                          <span dir="auto">{item.title || item.videoId}</span>
                        </Link>
                        <div className="text-fg-muted text-xs" dir="ltr">{item.videoId}</div>
                      </td>
                      <td className={tdClass}><CellValue value={item.reason || t('errorsPage.noReason')} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {canProcess && !formatFlagged && <SectionLoadError testId="errors-format-error" message={t('errorsPage.formatLoadFailed')} retry={t('common.retry')} />}
      {formatFlagged && (
        <section aria-labelledby="errors-format">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h2 id="errors-format" className="text-xl font-semibold text-fg">{t('errorsPage.formatTitle')}</h2>
            <Link href="/media/formats" className={linkClass}>{t('errorsPage.openFormats')}</Link>
          </div>
          {formatFlagged.items.length === 0 ? (
            <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="errors-format-empty">{t('errorsPage.formatEmpty')}</div>
          ) : (
            <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
              <table className="w-full" data-testid="errors-format">
                <caption className="sr-only">{t('errorsPage.formatTitle')}</caption>
                <thead className="border-b border-border">
                  <tr>
                    <th className={thClass} scope="col">{t('errorsPage.colWhen')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colVideo')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colReason')}</th>
                  </tr>
                </thead>
                <tbody>
                  {formatFlagged.items.map((v) => (
                    <tr key={v.id} className="border-b border-border last:border-0" data-video-id={v.id}>
                      <td className={tdClass}>{v.formatIssue?.at ? <CellTime value={v.formatIssue.at} /> : '—'}</td>
                      <td className={tdClass}>
                        <div className="font-medium text-fg">{v.title || v.id}</div>
                        <div className="text-fg-muted text-xs" dir="ltr">{v.id}</div>
                      </td>
                      <td className={tdClass}><CellValue value={v.formatIssue?.reason || t('errorsPage.noReason')} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {canReadContact && !contactFailed && <SectionLoadError testId="errors-contact-error" message={t('errorsPage.contactLoadFailed')} retry={t('common.retry')} />}
      {contactFailed && (
        <section aria-labelledby="errors-contact">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h2 id="errors-contact" className="text-xl font-semibold text-fg">{t('errorsPage.contactTitle')}</h2>
            <Link href="/contact?status=send_failed" className={linkClass}>{t('errorsPage.openContact')}</Link>
          </div>
          {contactFailed.messages.length === 0 ? (
            <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="errors-contact-empty">{t('errorsPage.contactEmpty')}</div>
          ) : (
            <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
              <table className="w-full" data-testid="errors-contact">
                <caption className="sr-only">{t('errorsPage.contactTitle')}</caption>
                <thead className="border-b border-border">
                  <tr>
                    <th className={thClass} scope="col">{t('errorsPage.colWhen')}</th>
                    <th className={thClass} scope="col">{t('contact.colFrom')}</th>
                    <th className={thClass} scope="col">{t('contact.colTopic')}</th>
                    <th className={thClass} scope="col">{t('errorsPage.colReason')}</th>
                  </tr>
                </thead>
                <tbody>
                  {contactFailed.messages.map((m) => (
                    <tr key={m.id} className="border-b border-border last:border-0" data-message-id={m.id}>
                      <td className={tdClass}><CellTime value={m.send_failed_at ?? m.updated_at} /></td>
                      <td className={tdClass}>
                        <Link href={`/contact/${encodeURIComponent(m.id)}`} className={linkClass} aria-label={t('contact.openMessage', { name: m.name })}>
                          <span dir="auto">{m.name}</span>
                        </Link>
                        <div className="text-fg-muted text-xs" dir="ltr">{m.email}</div>
                      </td>
                      <td className={tdClass}><CellValue value={translateDynamic(t, 'contactTopic', m.topic)} /></td>
                      <td className={`${tdClass} break-words`}><CellValue value={m.delivery_error || t('errorsPage.noReason')} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
      {canProcess && (
        <section aria-labelledby="errors-jobs" data-testid="errors-jobs-section">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h2 id="errors-jobs" className="text-xl font-semibold text-fg">{t('jobs.errorsTitle')}</h2>
            <Link href="/operations/jobs" className={linkClass}>{t('jobs.openAll')}</Link>
          </div>
          {!failedJobs ? (
            <SectionLoadError testId="errors-jobs-error" message={t('jobs.panelUnknown')} retry={t('common.retry')} />
          ) : failedJobs.length === 0 ? (
            <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="errors-jobs-empty">{t('jobs.emptyFailed')}</div>
          ) : (
            <JobsTable jobs={failedJobs} permissions={jobPermissions} testId="errors-jobs" />
          )}
        </section>
      )}
      {indexRebuilds === null && <SectionLoadError testId="errors-index-rebuilds-error" message={t('errorsPage.rebuildsUnavailable')} retry={t('common.retry')} />}
      {!!indexRebuilds?.length && <IndexRebuilds initial={indexRebuilds} />}
    </>
  );
}
