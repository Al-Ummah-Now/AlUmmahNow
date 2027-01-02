import { redirect } from 'next/navigation';
import { CampaignForm } from '@/components/ads/CampaignForm';
import { BackLink, Notice } from '@/components/content/parts';
import { ErrorAlert } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { editEndsApproval } from '@/lib/ads/model';
import { getAdCampaign, listUsableSponsors } from '@/lib/api/ads';
import { requireTab } from '@/lib/area-access';
import { getAdminSession } from '@/lib/auth';
import { loaded } from '../../load';

export const dynamic = 'force-dynamic';

/** Writing a new version of a campaign. What is approved keeps showing until the new version is approved. */
export default async function EditAdPage({ params }: { params: Promise<{ id: string }> }) {
  if (!(await requireTab('/ads', 'campaigns'))) return null;
  const { id } = await params;
  const { t } = await getI18n();
  const own = `/ads/${encodeURIComponent(id)}`;
  const [data, session] = await Promise.all([
    loaded('campaign', async () => {
      const found = await getAdCampaign(id);
      return [found, await listUsableSponsors(found?.sponsorId)] as const;
    }),
    getAdminSession(),
  ]);
  const campaign = data?.[0];
  // What waits for an approval is what the approver reads; the campaign's page says so
  if (campaign && (campaign.requestId || campaign.deletedAt)) redirect(own);
  return (
    <div>
      <BackLink href={own} label={campaign?.name ?? t('ads.campaign.all')} testId="ads-back" />
      {data && campaign && session ? (
        <>
          <div className="mb-4 max-w-3xl">
            <h1 className="text-3xl font-bold text-fg [overflow-wrap:anywhere]">{t('ads.campaign.editTitle', { name: campaign.name })}</h1>
            <p className="mt-1 text-fg-muted">{t(campaign.status === 'approved' ? 'ads.form.editIntro' : 'ads.form.intro')}</p>
          </div>
          {editEndsApproval(campaign, session.user.id) && <Notice tone="warn" testId="ad-edit-warning">{t('ads.form.othersAd')}</Notice>}
          <CampaignForm campaign={campaign} sponsors={data[1]} user={session.user.id} />
        </>
      ) : (
        <ErrorAlert testId="ads-load-error">{t(data ? 'ads.errors.not_found' : 'ads.loadFailed')}</ErrorAlert>
      )}
    </div>
  );
}
