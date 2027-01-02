import { notFound } from 'next/navigation';
import { getReport, restoreReportedComment, setReportReview, takeAction } from '@/lib/api/admin';
import type { ReportDetail } from '@/lib/api/types';
import { AdminApiError } from '@/lib/api/errors';
import { getI18n } from '@/i18n/server';
import { translateDynamic } from '@/i18n/translate';
import { ErrorAlert, StatusChip, cardClass, linkClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { ReportActions } from './actions';
import { ChildSafetyCard, ReportedAd, ReportedItem } from './item';
import { actionLabel, GUEST_REPORTER_ID, reportText } from './outcomes';
import { getAdminSession } from '@/lib/auth';
import { isSuperAdmin } from '@/lib/roles';
import { ReportReview } from './ReportReview';
import { RestoreComment } from './RestoreComment';

import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { HelpCard } from '@/components/help/HelpCard';
import { ReturnLink } from '@/components/ReturnLink';
export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ id: string }>;
}

export default async function ReportDetailPage({ params }: PageProps) {
  const { id } = await params;
  const { t, locale } = await getI18n();

  let data: ReportDetail | null = null;
  let failed = false;

  try {
    data = await getReport(id);
  } catch (e) {
    if (e instanceof AdminApiError && e.status === 404) {
      notFound();
    }
    failed = true;
    logger.error('[report] Failed to load report', { id, error: e instanceof Error ? e.message : String(e) });
  }

  const report = data?.report ?? null;
  if (!report && !failed) {
    notFound();
  }
  const open = report?.status === 'pending' || report?.status === 'reviewing';
  const childSafety = report?.reason === 'child_safety';
  const superAdmin = childSafety ? isSuperAdmin((await getAdminSession())?.user.role) : false;

  const text = report ? reportText(report, locale) : null;
  const takenLabel = report?.action ? actionLabel(report.entity_type, report.action) : null;
  const statusLabel = report ? translateDynamic(t, 'status', report.status) : '';

  return (
    <div>
      <div className="mb-6">
        <ReturnLink list="/moderation" className={linkClass}>
          <span aria-hidden="true" className="inline-block rtl:rotate-180">&larr;</span> {t('report.backToQueue')}
        </ReturnLink>
      </div>

      {failed && <ErrorAlert testId="report-error">{t('errors.loadReport')}</ErrorAlert>}

      {report && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2">
            <HelpCard as="div" help="moderation.report-details" className={cardClass} data-testid="report-details">
              <div className="flex flex-wrap justify-between items-start gap-3 mb-6">
                <h1 className="text-2xl font-bold text-fg">{t('report.title')}</h1>
                <StatusChip status={report.status} label={statusLabel} large help="moderation.report-status" />
              </div>

              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <dt className="text-fg-muted text-sm">{t('report.reportId')}</dt>
                  <dd className="text-fg font-mono text-sm break-all"><bdi dir="ltr" data-testid="report-id">{report.id}</bdi></dd>
                </div>
                <div>
                  <dt className="text-fg-muted text-sm">{t('report.entityType')}</dt>
                  <dd className="text-fg">{translateDynamic(t, 'entityType', report.entity_type)}</dd>
                </div>
                <div>
                  <dt className="text-fg-muted text-sm">{t('report.entityId')}</dt>
                  <dd className="text-fg font-mono text-sm break-all"><bdi dir="ltr">{report.entity_id}</bdi></dd>
                </div>
                <div>
                  <dt className="text-fg-muted text-sm">{t('report.reason')}</dt>
                  <dd className={childSafety ? 'text-danger-fg font-semibold' : 'text-fg'} data-testid="report-reason">{translateDynamic(t, 'reason', report.reason)}</dd>
                </div>
                <div>
                  <dt className="text-fg-muted text-sm">{t(report.reporter_id === GUEST_REPORTER_ID ? 'moderation.reporterFilter' : 'report.reporterId')}</dt>
                  {report.reporter_id === GUEST_REPORTER_ID ? (
                    <dd className="text-fg" data-testid="report-guest">{t('report.guest')}</dd>
                  ) : (
                    <dd className="text-fg font-mono text-sm break-all"><bdi dir="ltr">{report.reporter_id || t('report.anonymous')}</bdi></dd>
                  )}
                </div>
                <div>
                  <dt className="text-fg-muted text-sm">{t('report.created')}</dt>
                  <dd className="text-fg">
                    <LocalTime value={report.created_at} withTime />
                  </dd>
                </div>
              </dl>

              {data?.ad ? <ReportedAd ad={data.ad} report={report} locale={locale} t={t} /> : data?.item && <ReportedItem item={data.item} t={t} />}

              {text && (
                <div className="mt-6 pt-6 border-t border-border">
                  <h2 className="text-fg-muted text-sm mb-2">{t('report.description')}</h2>
                  <p className="own-dir text-fg whitespace-pre-wrap" dir="auto" data-testid="report-description">{text}</p>
                </div>
              )}

              {report.moderator_notes && (
                <div className="mt-6 pt-6 border-t border-border">
                  <h2 className="text-fg-muted text-sm mb-2">{t('report.moderatorNotes')}</h2>
                  <p className="text-fg whitespace-pre-wrap" dir="auto" data-testid="moderator-notes">{report.moderator_notes}</p>
                </div>
              )}

              {report.action && (
                <div className="mt-6 pt-6 border-t border-border">
                  <h2 className="text-fg-muted text-sm mb-2">{t('report.actionTaken')}</h2>
                  <p className="text-fg" data-testid="action-taken" data-action={report.action}>
                    {takenLabel ? t(takenLabel) : translateDynamic(t, 'action', report.action)}
                  </p>
                  {report.resolved_at && (
                    <p className="text-fg-subtle text-sm mt-1">
                      {fillNodes(t('report.resolvedOn'), { date: <LocalTime value={report.resolved_at} withTime /> })}
                    </p>
                  )}
                </div>
              )}
            </HelpCard>
          </div>

          <div className="lg:col-span-1">
            {/* A case is open already when the item is under a takedown */}
            {childSafety && !data?.item?.takenDown && <ChildSafetyCard report={report} intake={data?.intake ?? null} superAdmin={superAdmin} open={open} t={t} />}
            {open ? (
              <>
                {!data?.item?.takenDown && <ReportReview reportId={report.id} entityType={report.entity_type} status={report.status === 'reviewing' ? 'reviewing' : 'pending'} setReview={setReportReview} />}
                <ReportActions reportId={report.id} entityType={report.entity_type} outcomes={data?.outcomes ?? []} ad={data?.ad} act={takeAction} />
              </>
            ) : (
              <HelpCard as="div" help="moderation.report-closed" className={cardClass} data-testid="report-closed">
                <h2 className="text-lg font-semibold text-fg mb-4">{t('report.closedTitle')}</h2>
                <p className="text-fg-muted">{t('report.closedDescription', { status: statusLabel })}</p>
              </HelpCard>
            )}
            {data?.item?.type === 'comment' && !data.item.takenDown && <RestoreComment commentId={data.item.id} hidden={data.item.hiddenByModeration === true} restore={restoreReportedComment} />}
          </div>
        </div>
      )}
    </div>
  );
}
