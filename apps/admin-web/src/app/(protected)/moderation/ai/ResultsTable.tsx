/**
 * What the AI checked, one row per item: what was written, by whom and where; why it was marked and how sure the AI
 * was; what happened to it and when; and what to do now. The text has the most room: it is what people read. On a phone each row is a block that starts with the text. The page
 * passes the row's buttons, so this renders and tests without the API client.
 */
import type { ReactNode } from 'react';
import Link from '@/components/AppLink';
import { hrefFor as linkOf } from '@/components/search/autocomplete-model';
import { Tip } from '@/components/help/Tip';
import { CellTime } from '@/components/list/Cell';
import { SortHeaderGroup } from '@/components/list/SortHeader';
import { stackTable } from '@/components/stack-table';
import { linkClass } from '@/components/ui';
import { translateDynamic, type Translator } from '@/i18n/translate';
import type { Locale } from '@/i18n/config';
import { handledText, needsPerson, outcomeText, reasonText, sureness, whereText } from '@/lib/moderation/results';
import { rowText, writtenField, type AiRow } from '@/lib/moderation/evidence';
import { CheckSaid, EarlierText, Marked, QuotedText } from '@/components/moderation/Evidence';
import { formatPercent, type AiQueueItem, type AiQueueSort, type AiQueueTab } from '@al-ummah/shared-types';

const td = 'px-3 py-3 align-top text-sm';

/** What a second line of a cell is, on a phone: there the head of the table is not shown */
const PhoneLabel = ({ children }: { children: ReactNode }) => <><span className="me-1 inline-block text-xs font-medium text-fg-muted md:hidden">{children}</span>{' '}</>;

/** The whole name: it says what the text is about */
const Place = ({ name, href, unknown }: { name: string | null; href: string; unknown: string }) =>
  name ? <Link href={href} className={linkClass} data-testid="ai-row-place"><bdi>{name}</bdi></Link> : <span className="text-fg-muted" data-testid="ai-row-place">{unknown}</span>;

export function ResultsTable({ items, tab, sort, sortHref, t, locale, actions, select, selectAll }: {
  items: readonly AiRow[];
  tab: AiQueueTab;
  sort: AiQueueSort;
  sortHref: (sort: string) => string;
  t: Translator;
  locale: Locale;
  actions: (item: AiQueueItem) => ReactNode;
  /** The box that selects a row, and the one for the whole page */
  select?: (item: AiQueueItem) => ReactNode;
  selectAll?: ReactNode;
}) {
  const orderName = (s: string) => translateDynamic(t, 'ai.sorts', s);
  const head = { current: sort, hrefFor: sortHref, orderName, t };
  const dateLabel = t(tab === 'history' ? 'ai.columns.reviewed' : 'ai.columns.date');
  return (
    <div className="relative overflow-x-auto rounded-lg border border-border bg-surface">
      <table {...stackTable.table} className={`${stackTable.className} aun-fit w-full`} data-testid="ai-table">
        <caption className="sr-only">{t('ai.tableCaption')}</caption>
        <thead {...stackTable.rowgroup} className="bg-surface-2">
          <tr {...stackTable.row}>
            {select && <th {...stackTable.columnheader} scope="col" className="w-10 px-3 py-3 text-start">{selectAll}</th>}
            <SortHeaderGroup {...head} title={t('ai.columns.text')} heads={[{ label: t('ai.columns.where'), column: { asc: 'where_asc', desc: 'where_desc', first: 'asc' }, testId: 'ai-sort-where' }]} />
            <SortHeaderGroup {...head} className="md:w-[15%]" heads={[{ label: t('ai.columns.reason'), column: { asc: 'reason_asc', desc: 'reason_desc', first: 'asc' }, testId: 'ai-sort-reason' }, { label: t('ai.columns.sure'), column: { asc: 'confidence_asc', desc: 'confidence_desc', first: 'desc' }, testId: 'ai-sort-sure' }]} />
            <SortHeaderGroup {...head} className="md:w-[17%]" heads={[{ label: t('ai.columns.outcome'), column: { asc: 'state_asc', desc: 'state_desc', first: 'asc' }, testId: 'ai-sort-outcome' }, { label: dateLabel, column: { asc: 'oldest', desc: 'newest', first: 'desc' }, testId: 'ai-sort-date' }]} />
            <th {...stackTable.columnheader} scope="col" className="px-3 py-3 text-start align-top text-sm font-medium text-fg-muted md:w-[24%]">{t('ai.columns.actions')}</th>
          </tr>
        </thead>
        <tbody {...stackTable.rowgroup} className="divide-y divide-border">
          {items.map((item) => {
            const waits = needsPerson(item);
            const reason = reasonText(t, item);
            const scored = item.score !== null && item.state !== 'passed' && item.state !== 'not_checked';
            const handled = handledText(t, item);
            const author = item.author?.name ?? t('ai.unknownPerson');
            const buttons = actions(item);
            const shown = rowText(item);
            const field = writtenField(item.field);
            return (
              <tr key={item.id} {...stackTable.row} className={select ? 'relative has-[[data-row-box]:checked]:bg-surface-hover max-md:ps-10' : undefined} data-row-id={item.id} data-testid="ai-row" data-signal-id={item.id} data-state={item.state} data-waiting={waits ? 'true' : 'false'}>
                {select && <td role="cell" className={`${td} max-md:absolute max-md:start-0 max-md:top-2`}>{select(item)}</td>}
                <td role="cell" className={td}>
                  {field && <span className="block text-sm text-fg-muted" data-testid="ai-row-field">{t(`review.flags.field.${field}`)}</span>}
                  <Link href={`/moderation/ai/${encodeURIComponent(item.id)}`} className="block rounded text-base text-fg hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-focus" data-row-primary data-testid="ai-row-text">
                    {shown.words ? <span dir="auto" className="block break-words"><QuotedText words={shown.words} testId="ai-row-quote" /></span> : shown.text ? <span dir="auto" className="line-clamp-3 break-words">{shown.text}</span> : <span className="text-fg-muted">{t('ai.noText')}</span>}
                  </Link>
                  {shown.apart && <p dir="auto" className="mt-1 break-words text-base"><Marked testId="ai-row-quote">{shown.apart}</Marked></p>}
                  {shown.more && <Link href={`/moderation/ai/${encodeURIComponent(item.id)}`} className={`${linkClass} max-md:inline-block max-md:py-1`} data-testid="ai-row-read-all">{t('ai.readAll')}</Link>}
                  {shown.earlier && <div className="mt-1"><EarlierText t={t} testId="ai-row-earlier" /></div>}
                  {item.rationale && <CheckSaid sentence={item.rationale} t={t} locale={locale} className="mt-1" testId="ai-row-said" />}
                  <span className="mt-1 text-fg-muted max-md:block" data-testid="ai-row-author">
                    {item.author?.id ? <Link href={`/users/${encodeURIComponent(item.author.id)}`} className={linkClass}><bdi>{author}</bdi></Link> : <bdi>{author}</bdi>}
                  </span>
                  <span className="text-fg-muted max-md:hidden">{t('common.sep')}</span>
                  <span className="mt-1 break-words text-fg max-md:block" data-testid="ai-row-where">
                    <PhoneLabel>{t('ai.columns.where')}</PhoneLabel>
                    {whereText(t, item)}
                    {item.place && <>{': '}<Place name={item.place.name} href={linkOf(item.place.link)} unknown={t('ai.unknownPlace')} /></>}
                  </span>
                </td>
                <td {...stackTable.cell(t('ai.columns.reason'))} className={`${td} text-fg ${reason ? '' : 'max-md:hidden'}`}>
                  <span data-testid="ai-row-reason">{reason ?? '—'}</span>
                  {scored && item.score !== null && (
                    <span className="mt-1 block text-fg-muted" data-testid="ai-row-sure">
                      <PhoneLabel>{t('ai.columns.sure')}</PhoneLabel>
                      {t(sureness(item.score))} {formatPercent(locale, item.score)}
                    </span>
                  )}
                </td>
                <td {...stackTable.cell(t('ai.columns.outcome'))} className={td}>
                  <span data-testid="ai-row-outcome">
                    {item.state === 'hidden' && item.hiddenBy === 'ai' ? (
                      <Tip help="moderation.ai-auto-hidden" className={waits ? 'font-semibold text-fg' : 'text-fg'} data-testid="ai-row-auto-hidden">{outcomeText(t, item)}</Tip>
                    ) : (
                      <span className={waits ? 'font-semibold text-fg' : 'text-fg'}>{outcomeText(t, item)}</span>
                    )}
                    {handled && <span className="mt-1 block text-fg-muted" data-testid="ai-row-handled">{handled}</span>}
                  </span>
                  <span className="mt-1 block text-fg-muted" data-testid="ai-row-date">
                    <PhoneLabel>{dateLabel}</PhoneLabel>
                    <CellTime value={tab === 'history' ? (item.handled?.at ?? item.createdAt) : item.createdAt} />
                  </span>
                </td>
                <td role="cell" className={`${td} max-md:pt-2`}>
                  <span className="flex flex-col gap-2">
                    {buttons}
                    {item.link && <Link href={linkOf(item.link)} className={`${linkClass} max-md:py-1`} data-testid="ai-row-view">{t('ai.row.view')}</Link>}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
