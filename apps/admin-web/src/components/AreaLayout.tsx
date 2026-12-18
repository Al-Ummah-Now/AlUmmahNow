import type { ReactNode } from 'react';
import { PageTabs } from '@/components/PageTabs';
import { ErrorAlert } from '@/components/ui';
import { areaTabs } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import type { MessageKey } from '@/i18n/translate';

interface AreaLayoutProps {
  /** The area's own path, a key of nav-model SUB_PAGES */
  area: string;
  title: MessageKey;
  subtitle: MessageKey;
  /** Shown instead of the area when the admin may open none of its tabs */
  noAccess: MessageKey;
  noAccessTestId: string;
  /** The tab bar's accessible name */
  tabsLabel: MessageKey;
  /** Query parameters every tab keeps (PageTabs `keep`) */
  keep?: readonly string[];
  testId?: string;
  tabTestIdPrefix?: string;
  /** Beside the title, e.g. a link the whole area shares */
  aside?: ReactNode;
  children: ReactNode;
}

/**
 * The frame of a split area: its title (the page's one h1), the tab bar and the current tab. Each tab is its own
 * route that loads only its own data; the area's error.tsx keeps this frame when a tab fails, so the other tabs still
 * open. Shown only to an admin who may open one of its tabs (the sidebar's rule).
 */
export async function AreaLayout({ area, title, subtitle, noAccess, noAccessTestId, tabsLabel, keep, testId, tabTestIdPrefix, aside, children }: AreaLayoutProps) {
  const [{ t }, { tabs }] = await Promise.all([getI18n(), areaTabs(area)]);
  if (!tabs.length) return <ErrorAlert testId={noAccessTestId}>{t(noAccess)}</ErrorAlert>;
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
        <div className="max-w-3xl">
          <h1 className="text-3xl font-bold text-fg">{t(title)}</h1>
          <p className="text-fg-muted mt-1">{t(subtitle)}</p>
        </div>
        {aside}
      </div>
      <PageTabs area={area} label={tabsLabel} keep={keep} testId={testId} tabTestIdPrefix={tabTestIdPrefix} />
      {children}
    </div>
  );
}
