import Link from '@/components/AppLink';
import { PageTabs } from '@/components/PageTabs';
import { ErrorAlert, linkClass } from '@/components/ui';
import { getAdminSession } from '@/lib/auth';
import { canManageMedia, canReadMedia } from '@/lib/roles';
import { getI18n } from '@/i18n/server';

/**
 * Delivery (epic #687, docs/media-delivery/R2-DELIVERY-PLAN.md Phase 3), measurements only, split into tabs
 * (owner, 2026-11-30): Overview (the period's speed, playback and cost), Live (transcodes and playback now), Jobs
 * (recent R2 transcodes), Troubleshooting (one video's transcode, the Cloudflare figures) and HDR check. Each tab is
 * its own route that loads only its own data, so a failing tab never takes the others down (error.tsx keeps this
 * header and the tabs). Moderators (media:read) see the Live tab only, read only.
 */
export default async function DeliveryLayout({ children }: { children: React.ReactNode }) {
  const { t } = await getI18n();
  const session = await getAdminSession();
  if (!canReadMedia(session?.user.role)) {
    return <ErrorAlert testId="delivery-no-access">{t('mediaDelivery.noAccess')}</ErrorAlert>;
  }
  const manage = canManageMedia(session?.user.role);
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
        <div className="max-w-3xl">
          <h1 className="text-3xl font-bold text-fg">{t('mediaDelivery.title')}</h1>
          <p className="text-fg-muted mt-1" data-testid={manage ? undefined : 'delivery-read-only'}>{manage ? t('mediaDelivery.subtitle') : t('mediaDelivery.readOnlyNote')}</p>
        </div>
        {manage && (
          <Link href="/media-providers" className={`${linkClass} text-sm`} data-testid="delivery-providers-link">
            {t('mediaDelivery.providersLink')}
          </Link>
        )}
      </div>
      <PageTabs area="/delivery" label="subPages.delivery.label" />
      {children}
    </div>
  );
}
