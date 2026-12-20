import type { ReactNode } from 'react';
import { AreaLayout } from '@/components/AreaLayout';

export const dynamic = 'force-dynamic';

/**
 * Videos admin › Discovery (wiki E07 "Discovery ranking"), split into tabs (owner 2026-12-20: a Save is the end of
 * its page): Pins, Featured video, Home & ranking, Channels, Never shown and History, each its own route (nav-model
 * SUB_PAGES). Every admin role reads; changes need discovery:manage (admins and super admins), audited in admin-api.
 */
export default function DiscoveryLayout({ children }: { children: ReactNode }) {
  return (
    <AreaLayout area="/discovery" title="discovery.title" subtitle="discovery.subtitle" noAccess="discovery.loadError" noAccessTestId="discovery-no-access" tabsLabel="subPages.discovery.label">
      {children}
    </AreaLayout>
  );
}
