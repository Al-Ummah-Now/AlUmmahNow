import Link from '@/components/AppLink';
import { fillNodes } from '@/components/audit/fill';
import { FilterForm } from '@/components/content/FilterForm';
import { hrefWith, type SearchParams } from '@/components/content/query';
import { SortMenu } from '@/components/list/SortMenu';
import { TablePager } from '@/components/list/TablePager';
import { PriorityTabs } from '@/components/PriorityTabs';
import { ErrorAlert, linkClass } from '@/components/ui';
import type { Locale } from '@/i18n/config';
import { getI18n } from '@/i18n/server';
import { formatNumber, translateDynamic } from '@/i18n/translate';
import { closeAiOutdated, getAiConfig, getAiSummary, getAiUsage, listAiQueue } from '@/lib/api/admin';
import { getReviewSettings } from '@/lib/api/review';
import { sortHref } from '@/lib/list/sort';
import { tablePageSize } from '@/lib/list/page-size-server';
import { logger } from '@/lib/logger';
import { AI_CATEGORIES, AI_LANGUAGES, aiListQuery, aiSortsOf, defaultAiSort } from '@/lib/moderation/results';
import { AI_CHECK_RESULTS, AI_QUEUE_TABS, MODERATION_SURFACES, type AiQueuePage, type AiQueueTab } from '@al-ummah/shared-types';
import { AllBox, BulkAnswers, RowBox } from '@/components/moderation/BulkAnswers';
import { getAdminSession } from '@/lib/auth';
import { canManageReviewSettings } from '@/lib/roles';
import { answersChange } from '@/lib/moderation/evidence';
import { AnswerHint } from './AnswerHint';
import { ChecksState } from './ChecksState';
import { CloseOutdated } from './CloseOutdated';
import { ResultsTable } from './ResultsTable';
import { RowActionsApi } from './RowActionsApi';

export const dynamic = 'force-dynamic';

const PATH = '/moderation/ai';

/** "245", or "10,000+" where a tab holds more than is counted. */
const countText = (data: Pick<AiQueuePage, 'counts' | 'more'>, tab: AiQueueTab, locale: Locale) => `${formatNumber(data.counts[tab], locale)}${data.more.includes(tab) ? '+' : ''}`;

/** What the AI said about comments, chat, posts and titles: what needs a person, what was reviewed, and every check. */
export default async function AiModerationPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const raw = await searchParams;
  const pageSize = await tablePageSize('moderation.ai', raw);
  const { t, locale } = await getI18n();
  const { tab, sort, page, filters } = aiListQuery(raw);
  const standard = defaultAiSort(tab);

  // The list is the page; anything else that fails leaves its own line out
  const read = <T,>(what: string, value: Promise<T>): Promise<T | null> =>
    value.catch((e: unknown) => {
      logger.error('[ai-moderation] Failed to load', { what, error: e instanceof Error ? e.message : String(e) });
      return null;
    });
  const [data, config, usage, summary, review, session] = await Promise.all([
    read('queue', listAiQueue({ tab, sort, limit: pageSize, offset: (page - 1) * pageSize, ...filters })),
    read('config', getAiConfig()),
    read('usage', getAiUsage(1)),
    read('summary', getAiSummary()),
    read('review settings', getReviewSettings()),
    read('session', getAdminSession()),
  ]);

  const viewerId = session?.user.id ?? null;
  // What the AI flagged; nothing while admin-api takes only one answer at a time
  const selectable = (data?.items ?? []).filter((item) => answersChange(item) && item.state !== 'passed' && item.state !== 'not_checked').map((item) => item.id);

  // The address as it is now: the tab, the filters, the order and the page size
  const query = { tab: tab === 'action' ? undefined : tab, ...filters, sort: sort === standard ? undefined : sort, pageSize: typeof raw.pageSize === 'string' ? String(pageSize) : undefined };
  const here = hrefWith('', query).slice(1);
  const filtered = Object.keys(filters).length > 0;
  const options = (values: readonly string[], prefix: string) => values.map((value) => ({ value, label: translateDynamic(t, prefix, value) }));

  return (
    <div>
      <div className="mb-4">
        <h1 className="text-3xl font-bold text-fg">{t('ai.title')}</h1>
        <p className="mt-1 max-w-prose text-fg-muted">{t('ai.subtitle')}</p>
      </div>

      <ChecksState config={config} usage={usage} summary={summary} media={review?.effectiveMode ?? null} t={t} locale={locale} />

      {canManageReviewSettings(session?.user.role) && <div className="mb-6"><CloseOutdated close={closeAiOutdated} /></div>}

      <PriorityTabs
        label={t('ai.title')}
        testId="ai-tabs"
        className="mb-4 border-b border-border"
        rowClassName="gap-1"
        tabClassName="inline-flex items-center gap-2 whitespace-nowrap px-3 py-2 -mb-px border-b-2 font-medium rounded-t focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        currentClassName="border-accent text-fg"
        idleClassName="border-transparent text-fg-muted hover:text-fg hover:border-border"
        tabTestIdPrefix="ai-tab-"
        tabs={AI_QUEUE_TABS.map((id) => ({
          id,
          label: t(`ai.tabs.${id}`),
          // Another tab, the same filters, in its own order
          href: hrefWith(PATH, query, { tab: id === 'action' ? undefined : id, sort: undefined }),
          current: id === tab,
          extra: data ? <span className="rounded bg-surface-2 px-1.5 py-0.5 text-xs" data-pill="plain" data-help-exempt="the tab's count, named by the tab" data-testid={`ai-tab-count-${id}`}>{countText(data, id, locale)}</span> : undefined,
          extraKey: data ? countText(data, id, locale) : undefined,
        }))}
      />

      <FilterForm
        action={PATH}
        label={t('ai.title')}
        testId="ai-filters"
        className="mb-4"
        values={{ ...filters }}
        hidden={Object.fromEntries(Object.entries({ tab: query.tab, sort: query.sort, pageSize: query.pageSize }).filter((e): e is [string, string] => !!e[1]))}
        fields={[
          { kind: 'text', name: 'q', label: t('ai.search') },
          { kind: 'select', name: 'type', label: t('ai.columns.where'), options: options(MODERATION_SURFACES, 'aiSurface') },
          { kind: 'select', name: 'category', label: t('ai.filterReason'), options: options(AI_CATEGORIES, 'aiCategory') },
          { kind: 'select', name: 'result', label: t('ai.filterResult'), options: options(AI_CHECK_RESULTS, 'ai.result') },
          { kind: 'select', name: 'language', label: t('ai.filterLanguage'), options: options(AI_LANGUAGES, 'aiLanguage') },
        ]}
      />

      {tab === 'all' && <p className="mb-3 text-sm text-fg-muted" data-testid="ai-chat-note">{t('ai.chatNote')}</p>}

      {!data && <ErrorAlert testId="ai-error">{t('errors.loadReports')}</ErrorAlert>}

      {data && data.items.length === 0 && (
        <div data-help-exempt="an empty state: its text says there is nothing to show" className="space-y-2 rounded-lg border border-border bg-surface p-8 text-center text-balance text-fg-muted" data-testid="ai-empty">
          <p className="text-base text-fg">{t(filtered ? 'ai.empty.filtered' : `ai.empty.${tab}`)}</p>
          {!filtered && summary && summary.checked > 0 && <p>{t('ai.empty.checked', { count: summary.checked, days: summary.days })}</p>}
          {!filtered && config && !config.enabled && (
            <p data-testid="ai-empty-off">{fillNodes(t('ai.empty.off'), { settings: <Link href="/moderation/ai/settings" className={`${linkClass} underline`}>{t('ai.settingsLink')}</Link> })}</p>
          )}
        </div>
      )}

      {data && data.items.length > 0 && (
        <>
          <SortMenu value={sort} standard={standard} options={options(aiSortsOf(tab), 'ai.sorts')} />
          {tab === 'action' && <AnswerHint t={t} className="mb-3 max-w-prose" />}
          <BulkAnswers key={tab} kind="ai" ids={selectable}>
            <ResultsTable items={data.items} tab={tab} sort={sort} sortHref={(s) => sortHref(PATH, here, s, standard)} t={t} locale={locale} actions={(item) => <RowActionsApi item={item} viewerId={viewerId} />} {...(selectable.length > 0 ? { select: (item) => <RowBox id={item.id} label={(item.subjectLabel ?? t('ai.noText')).slice(0, 80)} />, selectAll: <AllBox /> } : {})} />
          </BulkAnswers>
        </>
      )}

      {data && <TablePager table="moderation.ai" position={{ kind: 'page', page, total: data.total }} pageSize={pageSize} shown={data.items.length} />}
    </div>
  );
}
