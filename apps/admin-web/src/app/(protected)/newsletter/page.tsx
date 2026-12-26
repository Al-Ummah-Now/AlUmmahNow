import { redirect } from 'next/navigation';
import Link from '@/components/AppLink';
import { MissingLanguageBadge } from '@/components/localized/LocalizedFieldPair';
import { getAdminSession } from '@/lib/auth';
import { canManageNewsletter } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import { type MessageKey } from '@/i18n/translate';
import { ErrorAlert, cardClass, linkClass, primaryButtonClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { logger } from '@/lib/logger';
import { AdminApiError } from '@/lib/api/errors';
import { getNewsletterIssue, listNewsletterIssues } from '@/lib/api/newsletter';
import type { IssueList, NewsletterIssue, SubscriberCounts } from '@/lib/api/newsletter-types';
import { IssueEditor } from './NewsletterAdmin';
import { numberFormat } from '@al-ummah/shared-types';
import { LocalTime } from '@/components/LocalTime';
import { RelatedSettings, SETTING_SECTION_CLASS, settingAnchorId } from '@/components/settings';
import { Sep } from '@/components/Sep';
import { NewsletterCounts, one, pageOf } from './shared';
import { ISSUE_OPEN } from './issue-open';
import { TablePager } from '@/components/list/TablePager';
import { tablePageSize } from '@/lib/list/page-size-server';
import { CellTime } from '@/components/list/Cell';
import { ReturnLink } from '@/components/ReturnLink';

export const dynamic = 'force-dynamic';

const ISSUE_TONE: Record<string, string> = { draft: 'text-fg-muted', sending: 'text-warning-fg', sent: 'text-success-fg' };

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Newsletter (AlUmmahNowUI#6): people sign up on www (double opt-in, unsubscribe in every email);
 * admins write issues here in English and Arabic and send them to every confirmed subscriber,
 * through the mail queue (retries; failures show on the Errors page with Retry). This is the Issues
 * tab (?issue=<id> opens one, ?issue=new writes one); Subscribers is its own route (subscribers/page.tsx).
 */
export default async function NewsletterPage({ searchParams }: PageProps) {
  const { t, locale } = await getI18n();
  const session = await getAdminSession();
  // The layout says when the admin may not manage the newsletter; no read is made for them
  if (!canManageNewsletter(session?.user.role)) return null;

  const params = await searchParams;
  // The old ?tab=subscribers link (when both lists were one page) opens the Subscribers tab with its filters
  if (one(params.tab) === 'subscribers') {
    const kept = new URLSearchParams();
    for (const k of ['q', 'status', 'page']) if (one(params[k])) kept.set(k, one(params[k]));
    redirect(`/newsletter/subscribers${kept.size ? `?${kept}` : ''}`);
  }
  const writing = one(params.issue) === 'new';
  const issueId = writing ? undefined : one(params.issue);
  const page = pageOf(one(params.page));
  const pageSize = await tablePageSize('newsletter.issues', params);

  let issues: IssueList | null = null;
  let issue: (NewsletterIssue & { subscribers: SubscriberCounts }) | null = null;
  let loadError = '';
  try {
    if (issueId) issue = await getNewsletterIssue(issueId);
    else issues = await listNewsletterIssues(page, pageSize);
  } catch (error) {
    logger.error('[newsletter] Failed to load', { tab: 'issues', error: error instanceof Error ? error.message : String(error) });
    loadError = error instanceof AdminApiError && error.status === 404 ? t('newsletter.notFound') : t('newsletter.loadFailed');
  }
  const counts = issues?.subscribers ?? issue?.subscribers ?? null;
  const number = (n: number) => numberFormat(locale).format(n);
  const subjectOf = (i: NewsletterIssue) => (locale === 'ar' ? i.subject_ar || i.subject_en : i.subject_en || i.subject_ar) || t('newsletter.untitled');

  return (
    <div>
      <NewsletterCounts counts={counts} t={t} locale={locale} />

      {loadError && <ErrorAlert testId="newsletter-load-error">{loadError}</ErrorAlert>}

      {!issueId && writing && issues && (
        <>
          <p className="mb-4"><ReturnLink className={linkClass} list="/newsletter" without={ISSUE_OPEN} data-testid="newsletter-back">{t('newsletter.back')}</ReturnLink></p>
          <IssueEditor issue={null} confirmed={issues.subscribers.confirmed} />
        </>
      )}

      {!issueId && !writing && issues && (
        <>
          <p className="mb-6"><Link className={primaryButtonClass} href="/newsletter?issue=new" data-testid="newsletter-new">{t('newsletter.newTitle')}</Link></p>
          <section id={settingAnchorId('newsletter-issues')} className={SETTING_SECTION_CLASS} aria-labelledby="newsletter-issues-title" data-testid="newsletter-issues">
            <h2 id="newsletter-issues-title" className="text-xl font-semibold text-fg mb-3">{t('newsletter.issuesTitle')}</h2>
            {issues.items.length === 0 ? (
              <p className="text-fg-muted" data-testid="newsletter-issues-empty">{t('newsletter.issuesEmpty')}</p>
            ) : (
              <div className="relative overflow-x-auto">
                <table role="table" className="w-full text-sm max-md:block">
                  <caption className="sr-only">{t('newsletter.issuesTitle')}</caption>
                  <thead role="rowgroup" className="max-md:hidden">
                    <tr role="row" className="text-fg-muted">
                      <th role="columnheader" scope="col" className="p-2 text-start font-medium">{t('newsletter.cols.subject')}</th>
                      <th role="columnheader" scope="col" className="p-2 text-start font-medium">{t('newsletter.cols.status')}</th>
                      <th role="columnheader" scope="col" className="p-2 text-end font-medium">{t('newsletter.cols.delivered')}</th>
                      <th role="columnheader" scope="col" className="p-2 text-start font-medium">{t('newsletter.cols.updated')}</th>
                    </tr>
                  </thead>
                  <tbody role="rowgroup" className="max-md:block">
                    {issues.items.map((i) => (
                      <tr role="row" key={i.id} className="border-t border-border max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-x-3 max-md:py-2" data-testid="newsletter-issue-row" data-status={i.status}>
                        <th role="rowheader" scope="row" className="p-2 text-start font-normal max-md:w-full max-md:min-w-0 max-md:px-0 max-md:pb-1">
                          <Link className={linkClass} href={`/newsletter?issue=${encodeURIComponent(i.id)}`}>{subjectOf(i)}</Link>{' '}
                          <MissingLanguageBadge pairs={[{ en: i.subject_en, ar: i.subject_ar }, { en: i.body_en, ar: i.body_ar }]} />
                        </th>
                        <td role="cell" className={`p-2 max-md:p-0 font-medium ${ISSUE_TONE[i.status]}`}><Tip help="newsletter.issue-status">{t(`newsletter.issueStatuses.${i.status}` as MessageKey)}</Tip></td>
                        <td role="cell" className={`p-2 max-md:p-0 text-end tabular-nums text-fg-muted ${i.status === 'draft' ? 'max-md:hidden' : ''}`}>{i.status === 'draft' ? '—' : <><span className="md:hidden">{t('newsletter.cols.delivered')} </span>{number(i.counts.sent + i.counts.sunk)}</>}</td>
                        <td role="cell" className="p-2 max-md:p-0 whitespace-nowrap text-fg-muted max-md:ms-auto"><CellTime value={i.finished_at ?? i.send_started_at ?? i.updated_at} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <TablePager table="newsletter.issues" position={{ kind: 'page', page, total: issues.total }} pageSize={pageSize} shown={issues.items.length} />
            <RelatedSettings settingId="newsletter-issues" className="mt-6 rounded-lg border border-border bg-surface p-4" />
          </section>
        </>
      )}

      {issueId && issue && (
        <>
          <p className="mb-4"><ReturnLink className={linkClass} list="/newsletter" without={ISSUE_OPEN} data-testid="newsletter-back">{t('newsletter.back')}</ReturnLink></p>
          {issue.status === 'draft' ? (
            <IssueEditor issue={issue} confirmed={issue.subscribers.confirmed} />
          ) : (
            <HelpCard help="newsletter.issue" className={`${cardClass} mb-6`} aria-labelledby="newsletter-issue-title" data-testid="newsletter-issue" data-status={issue.status}>
              <h2 id="newsletter-issue-title" className="text-lg font-semibold text-fg mb-1">{subjectOf(issue)}</h2>
              <p className={`text-sm font-medium mb-4 ${ISSUE_TONE[issue.status]}`} data-testid="newsletter-issue-status">
                <Tip help="newsletter.issue-status">{t(`newsletter.issueStatuses.${issue.status}` as MessageKey)}</Tip>
                {issue.send_started_at ? <><Sep /><LocalTime value={issue.send_started_at} withTime /></> : null}
              </p>
              <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5 mb-4" data-testid="newsletter-delivery">
                {(['sent', 'queued', 'failed', 'skipped', 'sunk'] as const).map((k) => (
                  <div key={k} data-delivery={k}>
                    <dt className="text-sm text-fg-muted">{t(`newsletter.delivery.${k}`)}</dt>
                    <dd className={`text-xl font-semibold tabular-nums ${k === 'failed' && issue.counts.failed ? 'text-danger-fg' : 'text-fg'}`}>{number(issue.counts[k])}</dd>
                  </div>
                ))}
              </dl>
              {issue.counts.failed > 0 && (
                <p className="text-sm text-fg-muted mb-4">
                  {t('newsletter.failedHint')} <Link className={linkClass} href="/errors">{t('newsletter.openErrors')}</Link>
                </p>
              )}
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {(['en', 'ar'] as const).map((l) => (
                  <article key={l} lang={l} dir={l === 'ar' ? 'rtl' : 'ltr'} className="border border-border rounded p-4" data-testid={`newsletter-issue-${l}`}>
                    <h3 className="font-semibold text-fg mb-2">{l === 'ar' ? issue.subject_ar : issue.subject_en}</h3>
                    <p className="whitespace-pre-wrap text-fg break-words">{l === 'ar' ? issue.body_ar : issue.body_en}</p>
                  </article>
                ))}
              </div>
            </HelpCard>
          )}
        </>
      )}

    </div>
  );
}
