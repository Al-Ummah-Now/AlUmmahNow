import { AreaLayout } from '@/components/AreaLayout';

/**
 * Analytics (owner, 2026-12-01: "i think you have serious issues with pages and analytics"): how viewers use the
 * videos site and how it performs for them, in one area. Site visits (every admin), Web vitals (ops:read) and
 * Playback quality per source, now and over a period (media:manage). Each tab is its own route with its own data.
 */
export default function AnalyticsLayout({ children }: { children: React.ReactNode }) {
  return (
    <AreaLayout area="/analytics" title="analyticsArea.title" subtitle="analyticsArea.subtitle" noAccess="analyticsArea.noAccess" noAccessTestId="analytics-no-access" tabsLabel="subPages.analytics.label">
      {children}
    </AreaLayout>
  );
}
