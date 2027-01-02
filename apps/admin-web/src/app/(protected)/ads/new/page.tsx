import { CampaignForm } from '@/components/ads/CampaignForm';
import { BackLink } from '@/components/content/parts';
import { ErrorAlert } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { listUsableSponsors } from '@/lib/api/ads';
import { requireTab } from '@/lib/area-access';
import { getAdminSession } from '@/lib/auth';
import { loaded } from '../load';

export const dynamic = 'force-dynamic';

/** Writing a new campaign. */
export default async function NewAdPage() {
  if (!(await requireTab('/ads', 'campaigns'))) return null;
  const { t } = await getI18n();
  const [sponsors, session] = await Promise.all([loaded('sponsors', () => listUsableSponsors()), getAdminSession()]);
  return (
    <div>
      <BackLink href="/ads" label={t('ads.campaign.all')} testId="ads-back" />
      <div className="mb-4 max-w-3xl">
        <h1 className="text-3xl font-bold text-fg">{t('ads.campaign.new')}</h1>
        <p className="mt-1 text-fg-muted">{t('ads.form.intro')}</p>
      </div>
      {sponsors && session ? <CampaignForm sponsors={sponsors} user={session.user.id} /> : <ErrorAlert testId="ads-load-error">{t('ads.loadFailed')}</ErrorAlert>}
    </div>
  );
}
