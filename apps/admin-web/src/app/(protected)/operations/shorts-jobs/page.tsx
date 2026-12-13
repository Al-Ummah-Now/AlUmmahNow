import { PriorityTabs } from '@/components/PriorityTabs';
import { formatNumber } from '@/i18n/translate';
import {
  ADMIN_SHORTS_JOB_DEFAULT_RANGE,
  ADMIN_SHORTS_JOB_KINDS,
  ADMIN_SHORTS_JOB_MAX_RANGE_DAYS,
  ADMIN_SHORTS_JOB_RANGES,
  ADMIN_SHORTS_JOB_STATES,
  parseShortsJobRange,
  shortsJobRangeDays,
  type AdminShortsJobKind,
  type AdminShortsJobRange,
  type AdminShortsJobState,
  type AdminShortsJobsPage,
  type AdminShortsJobsSummary,
} from '@al-ummah/shared-types';
import { getContentPermissions } from '@/lib/api/content';
import { getShortsJobsSummary, listShortsJobs } from '@/lib/api/shorts-jobs';
import type { AdminContentPermission } from '@/lib/api/content-types';
import { getI18n } from '@/i18n/server';
import { DashboardLink } from '@/components/jobs-dashboard/DashboardLink';
import { requireTab } from '@/lib/area-access';
import { ErrorAlert, linkClass } from '@/components/ui';
import { CursorPager, EmptyState, Notice, PageHeader } from '@/components/content/parts';
import { hrefWith, pickParams, type SearchParams } from '@/components/content/query';
import { logger } from '@/lib/logger';
import { ShortsJobsMetrics, ShortsJobsTable, ShortsRangePicker, ShortsSwitchNotices } from '@/components/content/shorts-jobs';
import { RelatedSettings } from '@/components/settings/RelatedSettings';
import { HelpCard } from '@/components/help/HelpCard';

export const dynamic = 'force-dynamic';

const BASE = '/operations/shorts-jobs';

/**
 * Shorts jobs (Operations; wiki AUN-SHORTS-SUGGEST and AUN-SHORTS-EXTRACT): the numbers of Short
 * suggestion runs and Shorts exports for a range of UTC days (presets or from/to, at most 92 days),
 * this month's allowances against the tiers, then the jobs of one kind by state, newest first, 50 at
 * a time (keyset), filtered by channel. Every admin reads; Retry and Cancel need creators:manage
 * (admin-api audits them). Failures that gave up are on the Errors page too, with the same Retry.
 */
export default async function ShortsJobsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  if (!(await requireTab('/operations', 'shorts-jobs'))) return null;
  const raw = await searchParams;
  const params = pickParams(raw, {
    range: [...ADMIN_SHORTS_JOB_RANGES, 'custom'],
    from: 'date',
    to: 'date',
    kind: [...ADMIN_SHORTS_JOB_KINDS],
    state: [...ADMIN_SHORTS_JOB_STATES],
    channel: 'text',
    cursor: 'text',
  });
  const { t, locale } = await getI18n();

  // The range: a preset ending today, or the custom days when they are valid (else the default, said)
  const custom = params.range === 'custom' ? parseShortsJobRange(params.from, params.to) : null;
  const badRange = params.range === 'custom' && !custom;
  const preset = (params.range && params.range !== 'custom' ? params.range : ADMIN_SHORTS_JOB_DEFAULT_RANGE) as AdminShortsJobRange;
  const range = custom ?? shortsJobRangeDays(preset, new Date());
  const rangeKey: AdminShortsJobRange | 'custom' = custom ? 'custom' : preset;
  const kind = (params.kind as AdminShortsJobKind | undefined) ?? 'suggest';
  const state = (params.state as AdminShortsJobState | undefined) ?? 'all';
  const channel = params.channel && /^[A-Za-z0-9_-]{1,128}$/.test(params.channel) ? params.channel : undefined;
  const cursor = params.cursor?.slice(0, 400);
  const rangeQuery: Record<string, string> = custom ? { range: 'custom', from: range.from, to: range.to } : { range: preset };
  const listQuery: Record<string, string | undefined> = { ...rangeQuery, kind, state, channel };

  let summary: AdminShortsJobsSummary | null = null;
  let page: AdminShortsJobsPage | null = null;
  let permissions: AdminContentPermission[] = [];
  const [s, p, perms] = await Promise.allSettled([
    getShortsJobsSummary({ from: range.from, to: range.to }),
    listShortsJobs({ from: range.from, to: range.to, kind, state, channel, cursor, limit: 50 }),
    getContentPermissions(),
  ]);
  if (s.status === 'fulfilled') summary = s.value;
  else logger.error('[shorts-jobs] Summary failed to load', { error: s.reason instanceof Error ? s.reason.message : String(s.reason) });
  if (p.status === 'fulfilled') page = p.value;
  else logger.error('[shorts-jobs] List failed to load', { error: p.reason instanceof Error ? p.reason.message : String(p.reason) });
  if (perms.status === 'fulfilled') permissions = perms.value;
  const canManage = permissions.includes('creators:manage');
  // Cancelled exists for both kinds: a run an admin or creator stopped is a failed run with reason "cancelled"
  const states = ADMIN_SHORTS_JOB_STATES;

  return (
    <div>
      <PageHeader locale={locale} title={t('shortsJobs.title')} subtitle={t('shortsJobs.subtitle')} t={t} inArea>
        <DashboardLink pipeline="shorts" />
      </PageHeader>
      {badRange && <Notice tone="warn" testId="shorts-jobs-bad-range">{t('shortsJobs.range.invalid', { max: formatNumber(ADMIN_SHORTS_JOB_MAX_RANGE_DAYS, locale) })}</Notice>}
      {summary && <ShortsSwitchNotices switches={summary.switches} />}
      <ShortsRangePicker current={rangeKey} from={range.from} to={range.to} baseQuery={{ kind, state, ...(channel ? { channel } : {}) }} />
      {!summary && <ErrorAlert testId="shorts-jobs-summary-error">{t('content.loadFailed')}</ErrorAlert>}
      {summary && <ShortsJobsMetrics summary={summary} />}

      <HelpCard as="section" help="operations.shorts-list" className="min-w-0" aria-labelledby="shorts-jobs-list-title" data-testid="shorts-jobs-list">
        <h2 id="shorts-jobs-list-title" className="mb-3 text-lg font-semibold text-fg">{t('shortsJobs.listTitle')}</h2>
        <PriorityTabs
          label={t('shortsJobs.kindFilter')}
          testId="shorts-jobs-kinds"
          className="mb-3"
          rowClassName="gap-2"
          tabClassName="inline-flex items-center whitespace-nowrap rounded border px-3 py-1.5 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          currentClassName="border-accent bg-accent text-accent-fg"
          idleClassName="border-border text-fg hover:border-accent"
          tabs={ADMIN_SHORTS_JOB_KINDS.map((k) => ({
            id: k,
            label: t(k === 'suggest' ? 'shortsJobs.suggestTitle' : 'shortsJobs.extractTitle'),
            href: hrefWith(BASE, { ...rangeQuery, kind: k, state, channel }),
            current: k === kind,
          }))}
        />
        <PriorityTabs
          label={t('shortsJobs.stateFilter')}
          testId="shorts-jobs-states"
          className="mb-4 border-b border-border"
          rowClassName="gap-1"
          tabClassName="inline-flex items-center gap-2 whitespace-nowrap px-3 py-2 -mb-px border-b-2 text-sm font-medium rounded-t focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          currentClassName="border-accent text-fg"
          idleClassName="border-transparent text-fg-muted hover:text-fg hover:border-border"
          tabs={states.map((st) => {
            const count = page?.counts[st];
            return {
              id: st,
              label: t(`shortsJobs.states.${st}`),
              href: hrefWith(BASE, { ...rangeQuery, kind, state: st, channel }),
              current: st === state,
              extra: count ? <span className="tabular-nums" data-testid={`shorts-jobs-count-${st}`}>{formatNumber(count, locale)}</span> : undefined,
              extraKey: String(count ?? ''),
            };
          })}
        />
        <form method="get" action={BASE} className="mb-4 flex flex-wrap items-end gap-2" data-testid="shorts-jobs-channel-filter">
          {Object.entries({ ...rangeQuery, kind, state }).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
          <label className="flex flex-col text-xs text-fg-muted">
            {t('shortsJobs.channelFilter')}
            <input type="text" name="channel" defaultValue={channel ?? ''} dir="ltr" placeholder={t('shortsJobs.channelPlaceholder')} className="mt-1 w-64 max-w-full rounded border border-border bg-surface-2 px-2 py-1 font-mono text-sm text-fg" data-testid="shorts-jobs-channel" />
          </label>
          <button type="submit" className="rounded border border-border px-3 py-1.5 text-sm text-fg hover:border-accent" data-testid="shorts-jobs-channel-apply">{t('shortsJobs.filter')}</button>
          {channel && <a href={hrefWith(BASE, { ...rangeQuery, kind, state })} className={`${linkClass} text-sm`} data-testid="shorts-jobs-channel-clear">{t('shortsJobs.clearFilter')}</a>}
        </form>
        {!page && <ErrorAlert testId="shorts-jobs-error">{t('content.loadFailed')}</ErrorAlert>}
        {page && page.jobs.length === 0 && <EmptyState>{t('shortsJobs.empty')}</EmptyState>}
        {page && page.jobs.length > 0 && <ShortsJobsTable kind={kind} jobs={page.jobs} canManage={canManage} />}
        {page && (
          <CursorPager
            hasCursor={!!cursor}
            nextHref={page.nextCursor ? hrefWith(BASE, { ...listQuery, cursor: page.nextCursor }) : null}
            firstHref={hrefWith(BASE, listQuery)}
            labels={{ first: t('shortsJobs.firstPage'), next: t('shortsJobs.nextPage') }}
            t={t}
          />
        )}
      </HelpCard>
      <RelatedSettings settingId="operations-shorts-jobs" className="mt-8" />
    </div>
  );
}
