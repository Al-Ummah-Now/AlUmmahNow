import type { ReactNode } from 'react';
import { AreaLayout } from '@/components/AreaLayout';
import { AreaDrafts } from '@/components/settings';

export const dynamic = 'force-dynamic';

/**
 * Social posting (wiki AUN-SOCIAL, SOC-1; owner 2026-11-14: X, Telegram, Bluesky and Mastodon, no Meta), split into
 * tabs (owner 2026-12-20: a Save is the end of its page). Every admin role reads it; changing needs settings:manage,
 * audited in admin-api.
 */
export default function SocialPostingLayout({ children }: { children: ReactNode }) {
  return (
    <AreaDrafts name="social">
      <AreaLayout area="/social" title="socialPosting.title" subtitle="socialPosting.subtitle" noAccess="socialPosting.loadFailed" noAccessTestId="social-no-access" tabsLabel="subPages.social.label">
        {children}
      </AreaLayout>
    </AreaDrafts>
  );
}
