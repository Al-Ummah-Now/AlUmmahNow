import type { ReactNode } from 'react';
import { OnTab } from '@/components/ads/OnTab';
import Link from '@/components/AppLink';
import { AreaLayout } from '@/components/AreaLayout';
import { ErrorAlert, primaryButtonClass } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { areaTabs } from '@/lib/area-access';

export const dynamic = 'force-dynamic';

/**
 * Ads (wiki AUN-ADS §5): the title, "New campaign" and the tab bar, which stay while the tabs change. Writing a campaign
 * and a campaign's own page have their own title and a link back instead. Admins and super admins only.
 */
export default async function AdsLayout({ children }: { children: ReactNode }) {
  const [{ t }, { tabs }] = await Promise.all([getI18n(), areaTabs('/ads')]);
  if (!tabs.length) return <ErrorAlert testId="ads-no-access">{t('ads.noAccess')}</ErrorAlert>;
  return (
    <>
      <OnTab area="/ads">
        <AreaLayout
          area="/ads"
          title="nav.ads"
          subtitle="ads.subtitle"
          noAccess="ads.noAccess"
          noAccessTestId="ads-no-access"
          tabsLabel="ads.tabs.label"
          aside={<Link href="/ads/new" className={primaryButtonClass} data-testid="ads-new">{t('ads.campaign.new')}</Link>}
        >
          {null}
        </AreaLayout>
      </OnTab>
      {children}
    </>
  );
}
