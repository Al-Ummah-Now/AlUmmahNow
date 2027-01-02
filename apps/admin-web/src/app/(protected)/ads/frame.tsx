import Link from '@/components/AppLink';
import { AreaLayout } from '@/components/AreaLayout';
import { primaryButtonClass } from '@/components/ui';
import { getI18n } from '@/i18n/server';

/**
 * Ads (wiki AUN-ADS §5): the title, "New campaign" and the tab bar. Around each tab, not a layout: writing a campaign
 * and a campaign's own page have their own title and a link back.
 */
export async function AdsFrame({ children }: { children: React.ReactNode }) {
  const { t } = await getI18n();
  return (
    <AreaLayout
      area="/ads"
      title="nav.ads"
      subtitle="ads.subtitle"
      noAccess="ads.loadFailed"
      noAccessTestId="ads-no-access"
      tabsLabel="ads.tabs.label"
      aside={<Link href="/ads/new" className={primaryButtonClass} data-testid="ads-new">{t('ads.campaign.new')}</Link>}
    >
      {children}
    </AreaLayout>
  );
}
