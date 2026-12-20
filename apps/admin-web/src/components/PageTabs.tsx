'use client';

import { createContext, Suspense, useContext, type ReactNode } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { PriorityTabs } from '@/components/PriorityTabs';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { currentSubPage, SUB_PAGES, visibleSubPages } from '@/components/shell/nav-model';
import { useNavAccess } from '@/components/shell/nav-access';

/**
 * The look of a page's tab bar: an underlined row under a hairline. Shared so every split area (and any other
 * row of route tabs) looks the same.
 */
export const PAGE_TAB_CLASSES = {
  className: 'mb-6 border-b border-border',
  rowClassName: 'gap-1',
  tabClassName:
    'inline-flex min-h-11 items-center gap-2 whitespace-nowrap px-3 py-2 -mb-px border-b-2 text-sm font-medium rounded-t focus:outline-none focus-visible:ring-2 focus-visible:ring-focus',
  currentClassName: 'border-accent text-fg',
  idleClassName: 'border-transparent text-fg-muted hover:text-fg hover:border-border',
} as const;

/**
 * Marks on an area's tabs from the page below them (a client provider around the area's layout): a tab with unsaved
 * edits or a value to fix, when the area's tabs share one draft (Captions & translation). `moreExtra` marks More for
 * the tabs in its menu. Absent in every other area.
 */
export interface PageTabMarks {
  extra: (id: string) => ReactNode;
  /** Changes when a tab's mark changes, so the row is measured again */
  extraKey: (id: string) => string;
  moreExtra?: (menuIds: readonly string[]) => ReactNode;
}

export const PageTabMarksContext = createContext<PageTabMarks | null>(null);

interface PageTabsProps {
  /** The area's sidebar link (a key of SUB_PAGES), e.g. "/media" */
  area: string;
  /** The nav's accessible name */
  label: MessageKey;
  /** Query parameters kept on every tab's link: choices shared by the area's tabs (Operations: env and range) */
  keep?: readonly string[];
  /** Test ids: `<testId>` on the nav, `<testId>-tab-<id>` on the tabs (default: the area's name) */
  testId?: string;
  tabTestIdPrefix?: string;
}

/**
 * The tab bar of an area split into sub-pages (nav-model SUB_PAGES): a nav of links, the current one
 * `aria-current="page"`. One row that never wraps or cuts a tab at the edge (#1669): the tabs that fit, the rest
 * under "More" (PriorityTabs), so a phone never scrolls the page sideways. Only the tabs this admin may open are
 * shown, by the sidebar's own rules.
 */
export function PageTabs(props: PageTabsProps) {
  // The search parameters are read on the client (a layout gets none); Suspense keeps that from holding up the page
  return (
    <Suspense fallback={null}>
      <Tabs {...props} />
    </Suspense>
  );
}

function Tabs({ area, label, keep, testId, tabTestIdPrefix }: PageTabsProps) {
  const { t } = useLanguage();
  const pathname = usePathname();
  const search = useSearchParams();
  const kept = new URLSearchParams();
  for (const name of keep ?? []) {
    const value = search.get(name);
    if (value) kept.set(name, value);
  }
  const query = kept.toString();
  const access = useNavAccess();
  const marks = useContext(PageTabMarksContext);
  const pages = access ? visibleSubPages(area, access) : (SUB_PAGES[area] ?? []);
  const current = currentSubPage(area, pathname);
  const name = testId ?? `${area.replace(/^\//, '')}-tabs`;
  if (pages.length < 2) return null;
  return (
    <PriorityTabs
      label={t(label)}
      testId={name}
      tabTestIdPrefix={tabTestIdPrefix ?? `${name.replace(/s$/, '')}-`}
      {...PAGE_TAB_CLASSES}
      moreExtra={marks?.moreExtra}
      tabs={pages.map((p) => ({
        id: p.id,
        label: t(p.label),
        href: query ? `${p.href}?${query}` : p.href,
        current: p.id === current?.id,
        ...(marks ? { extra: marks.extra(p.id), extraKey: marks.extraKey(p.id) } : {}),
      }))}
    />
  );
}
