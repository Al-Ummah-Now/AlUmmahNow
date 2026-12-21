import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { cardClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { DeletedIncidents, IncidentCard } from './StatusAdmin';
import { loadOverview } from './load';

export const dynamic = 'force-dynamic';

/** Status › Incidents, the area's own page: what is open (each takes updates), what closed lately, and the recently deleted. */
export default async function StatusIncidentsPage() {
  if (!(await requireTab('/status', 'incidents'))) return null;
  const [{ t }, { overview, failed }] = await Promise.all([getI18n(), loadOverview()]);
  if (!overview) return failed;
  return (
    <>
      <section className="mb-6" aria-labelledby="status-open-title" data-testid="status-open">
        <h2 id="status-open-title" className="text-xl font-semibold text-fg mb-3">{t('statusPage.open')}</h2>
        {overview.open.length ? overview.open.map((i) => <IncidentCard key={i.id} incident={i} open />) : <p className="text-fg-muted" data-testid="status-open-empty">{t('statusPage.openEmpty')}</p>}
      </section>

      <section className="mb-6" aria-labelledby="status-recent-title" data-testid="status-recent">
        <h2 id="status-recent-title" className="text-xl font-semibold text-fg mb-3">{t('statusPage.recent')}</h2>
        {overview.recent.length ? overview.recent.map((i) => <IncidentCard key={i.id} incident={i} open={false} />) : <p className="text-fg-muted">{t('statusPage.recentEmpty')}</p>}
      </section>

      <HelpCard help="status.deleted" className={cardClass} aria-labelledby="status-deleted-title" data-testid="status-deleted">
        <h2 id="status-deleted-title" className="text-lg font-semibold text-fg mb-3">{t('statusPage.deletedTitle')}</h2>
        <DeletedIncidents items={overview.deleted} />
      </HelpCard>
    </>
  );
}
