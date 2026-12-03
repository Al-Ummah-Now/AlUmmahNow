'use client';

/**
 * Settings section links under a settings header. Uses main's PriorityStrip
 * with `.tab-strip` / `.tab-item` / `.tab-more` so all tabs sit on one row
 * and any overflow collapses into the "More" menu cleanly without horizontal
 * scrolling. Uses AppLink so all navigation stays inside the localized router.
 */

import React from 'react';
import Link from '@/components/common/AppLink';
import { PriorityStrip, type PriorityItem } from '@/components/ui/PriorityStrip';
import { useLanguage } from '@/hooks/useLanguage';
import { cn } from '@/lib/utils';

export interface SettingsTabItem {
  key: string;
  label: string;
  href: string;
}

interface SettingsTabNavProps {
  items: SettingsTabItem[];
  current: string;
  testId?: string;
}

interface StripTabItem extends PriorityItem {
  href: string;
}

export function SettingsTabNav({ items, current, testId = 'settings-tab-nav' }: SettingsTabNavProps) {
  const { t, dir } = useLanguage();
  const stripItems: StripTabItem[] = items.map((item) => ({
    id: item.key,
    label: item.label,
    href: item.href,
    current: item.key === current,
  }));

  // The tabs' own surface (tabs.bg): their text colours are tuned against it, and the glass panel
  // painted here before dropped the active tab below 4.5:1 (Zujaj dark, #bce8ec on #2d6d74)
  return (
    <nav
      aria-label={t.inlineEdit.settingsSections}
      className="relative bg-[var(--fanous-c-tabs-bg,var(--card))] border-b border-border"
      data-testid={testId}
      dir={dir}
    >
      <div className="max-w-6xl mx-auto px-2 sm:px-5">
        <PriorityStrip
          items={stripItems}
          moreLabel={t.common.moreTabs}
          menuLabel={t.common.moreTabsMenu}
          moreClassName="tab-item tab-more"
          rowProps={{ className: 'tab-strip', dir }}
          testId={`${testId}-strip`}
          renderItem={(item) => (
            <Link
              key={item.id}
              href={item.href}
              aria-current={item.current ? 'page' : undefined}
              data-active={item.current ? 'true' : undefined}
              className={cn('tab-item whitespace-nowrap min-h-11 inline-flex items-center')}
              data-testid={`${testId}-${item.id}`}
            >
              {item.label}
            </Link>
          )}
        />
      </div>
    </nav>
  );
}

export default SettingsTabNav;
