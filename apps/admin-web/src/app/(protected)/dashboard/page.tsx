import { Suspense } from 'react';
import { CostsCard } from './CostsCard';
import Link from '@/components/AppLink';
import type { ReportStats } from '@al-ummah/shared-types';
import { getStats } from '@/lib/api/admin';
import { getI18n } from '@/i18n/server';
import { formatStat, type MessageKey } from '@/i18n/translate';
import { ErrorAlert, cardClass, linkClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import type { HelpId } from '@/lib/help/ids';
import { openReports } from './openReports';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

// A tool's card: its heading is the link, so the card's "!" sits beside it, never inside a link
const toolCardClass = 'bg-surface border border-border rounded-lg p-6';

export default async function AdminDashboard() {
  const { t, locale } = await getI18n();
  let stats: ReportStats | null = null;
  let failed = false;

  try {
    stats = await getStats();
  } catch (e) {
    failed = true;
    logger.error('[dashboard] Failed to load stats', { error: e instanceof Error ? e.message : String(e) });
  }

  const statCards: { key: string; label: MessageKey; value: number; tone: string; help: HelpId }[] = stats
    ? [
        { key: 'total', label: 'dashboard.totalReports', value: stats.total, tone: 'text-fg', help: 'dashboard.total' },
        { key: 'open', label: 'dashboard.open', value: openReports(stats.byStatus), tone: 'text-warning-fg', help: 'dashboard.open' },
        { key: 'resolved', label: 'dashboard.resolved', value: stats.byStatus.resolved, tone: 'text-success-fg', help: 'dashboard.resolved' },
        { key: 'dismissed', label: 'dashboard.dismissed', value: stats.byStatus.dismissed, tone: 'text-fg-muted', help: 'dashboard.dismissed' },
        { key: 'last24h', label: 'dashboard.last24Hours', value: stats.recentActivity.last24Hours, tone: 'text-info-fg', help: 'dashboard.last-24h' },
      ]
    : [];

  return (
    <div>
      <h1 className="text-3xl font-bold text-fg mb-8">{t('dashboard.title')}</h1>

      {failed && <ErrorAlert testId="stats-error">{t('errors.loadStats')}</ErrorAlert>}

      {stats && (
        <section aria-label={t('dashboard.statsLabel')}>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-6 mb-8">
            {statCards.map((card) => (
              <HelpCard as="div" key={card.key} help={card.help} className={cardClass} data-testid={`stat-${card.key}`}>
                <dl>
                  <dt className="text-fg-muted text-sm font-medium">{t(card.label)}</dt>
                  <dd className={`text-3xl font-bold mt-2 ${card.tone}`} data-value={card.value}>
                    {formatStat(card.value, locale)}
                  </dd>
                </dl>
              </HelpCard>
            ))}
          </div>
        </section>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <HelpCard as="div" help="dashboard.moderation" className={toolCardClass}>
          <h2 className="text-xl font-semibold text-fg mb-2"><Link href="/moderation" className={linkClass}>{t('dashboard.moderationTitle')}</Link></h2>
          <p className="text-fg-muted">{t('dashboard.moderationDescription')}</p>
          {stats && openReports(stats.byStatus) > 0 && (
            <Tip help="dashboard.open-reports" className="inline-block mt-4 bg-chip-pending-bg text-chip-pending-fg px-3 py-1 rounded-full text-sm font-medium">
              {t('dashboard.openBadge', { count: openReports(stats.byStatus) })}
            </Tip>
          )}
        </HelpCard>
        <HelpCard as="div" help="dashboard.translations" className={toolCardClass}>
          <h2 className="text-xl font-semibold text-fg mb-2"><Link href="/translations" className={linkClass}>{t('dashboard.translationsTitle')}</Link></h2>
          <p className="text-fg-muted">{t('dashboard.translationsDescription')}</p>
          <Tip help="dashboard.languages" className="inline-block mt-4 bg-chip-reviewing-bg text-chip-reviewing-fg px-3 py-1 rounded-full text-sm font-medium">
            EN / AR
          </Tip>
        </HelpCard>
        <HelpCard as="div" help="dashboard.indices" className={toolCardClass}>
          <h2 className="text-xl font-semibold text-fg mb-2"><Link href="/operations/indices" className={linkClass}>{t('dashboard.indicesTitle')}</Link></h2>
          <p className="text-fg-muted">{t('dashboard.indicesDescription')}</p>
        </HelpCard>
      </div>
      <Suspense fallback={null}><CostsCard /></Suspense>
    </div>
  );
}
