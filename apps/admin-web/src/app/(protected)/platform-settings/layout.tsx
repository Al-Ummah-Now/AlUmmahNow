import type { ReactNode } from 'react';
import { AreaLayout } from '@/components/AreaLayout';
import { HelpTips } from '@/components/help/HelpTips';
import { AreaDrafts } from '@/components/settings';
import { getI18n } from '@/i18n/server';
import { tipsFor } from '@/lib/help/content';

export const dynamic = 'force-dynamic';

/**
 * Platform settings: site-wide behaviour of the videos site and apps, split into tabs (owner 2026-12-20: a Save is
 * the end of its page): Limits, Retention, Notifications & alerts, Integrations and Credentials, each its own route
 * with one Save (nav-model SUB_PAGES). Every admin role reads it; changing needs settings:manage (admins and super
 * admins) or more, audited in admin-api. Edits survive a tab change (AreaDrafts).
 */
export default async function PlatformSettingsLayout({ children }: { children: ReactNode }) {
  const { locale } = await getI18n();
  return (
    <HelpTips tips={tipsFor(locale, 'platform-settings')}>
      <AreaDrafts name="platform-settings">
        <AreaLayout area="/platform-settings" title="platformSettings.title" subtitle="platformSettings.subtitle" noAccess="platformSettings.loadFailed" noAccessTestId="platform-settings-no-access" tabsLabel="subPages.platform.label">
          {children}
        </AreaLayout>
      </AreaDrafts>
    </HelpTips>
  );
}
