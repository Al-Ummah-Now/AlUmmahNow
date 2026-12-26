import { ReturnLink } from '@/components/ReturnLink';
import { getI18n } from '@/i18n/server';
import { cardClass, linkClass } from '@/components/ui';

export default async function ReportNotFound() {
  const { t } = await getI18n();

  return (
    <div data-help-exempt="a not-found page: its text says what happened" className={`${cardClass} text-center`} data-testid="report-not-found">
      <h1 className="text-2xl font-bold text-fg mb-2">{t('notFound.reportTitle')}</h1>
      <p className="text-fg-muted mb-6">{t('notFound.reportDescription')}</p>
      <ReturnLink list="/moderation" className={linkClass}>
        {t('report.backToQueue')}
      </ReturnLink>
    </div>
  );
}
