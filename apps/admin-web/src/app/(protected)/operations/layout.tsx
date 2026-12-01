import { AreaLayout } from '@/components/AreaLayout';

/**
 * Operations (docs/admin/LIVE_OPS.md Part A): the platform's own health. Overview (the figures and open alerts of one
 * environment), one tab per kind of Cloudflare resource (Databases also holds each D1 database's capacity and its
 * warning levels), Bot protection, the admin's background Jobs and the section Indices. The resource tabs keep the
 * environment and range; they are ops:read, while Jobs and Indices are open to every admin. Spend lives on Costs.
 */
export default function OperationsLayout({ children }: { children: React.ReactNode }) {
  return (
    <AreaLayout area="/operations" title="operations.title" subtitle="operations.subtitle" noAccess="operations.noAccess" noAccessTestId="ops-no-access" tabsLabel="subPages.operations.label" keep={['env', 'range']} testId="ops-tabs" tabTestIdPrefix="ops-tab-">
      {children}
    </AreaLayout>
  );
}
