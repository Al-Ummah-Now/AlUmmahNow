/**
 * Phone bottom nav highlights "You" / «أنت» across every page in the You section,
 * including History and Continue watching (/history, /history?view=continue),
 * while the desktop sidebar keeps History itself highlighted on /history.
 */
import React from 'react';
import { render, within } from '@testing-library/react';

let mockPathname = '/en/history';
let mockLang: 'en' | 'ar' = 'en';

jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: jest.fn() }),
}));

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => {
    const isAr = mockLang === 'ar';
    return {
      t: isAr
        ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS
        : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
      lang: mockLang,
      oppositeLanguage: isAr ? 'en' : 'ar',
    };
  },
}));

jest.mock('@/hooks/useFeatures', () => ({
  useFeatures: () => ({ features: { eventCalendar: false, quranText: false, quranEditions: false, appDownloads: false } }),
}));

jest.mock('@/lib/channel-design/use-channel-mode', () => ({ useChannelForcedMode: () => null }));
jest.mock('@/components/Header/HeaderSearch', () => ({ HeaderSearch: () => null }));
jest.mock('@/components/notifications/NotificationBell', () => ({ NotificationBell: () => null }));
jest.mock('@/components/UnifiedNavigation', () => ({ UnifiedNavigation: () => null }));
jest.mock('@/components/Header/UploadAction', () => ({ UploadAction: () => null }));
jest.mock('@/components/help/IdentityTour', () => ({ IdentityTour: () => null }));
jest.mock('../rail-breakpoint', () => ({ useRailMotion: jest.fn() }));
jest.mock('../rail-scroll', () => ({ useMoreBelow: () => ({ current: null }) }));

import { AppShell, currentTabHref, matchNavPath } from '../AppShell';

describe('AppShell phone tab bar "You" active state', () => {
  const enTabs = [
    { href: '/en/' },
    { href: '/en/explore' },
    { href: '/en/subscriptions' },
    { href: '/en/library', tabPaths: ['/en/history'] },
  ];

  it('matches You tab on Library, Watch later, Liked, Saved posts, and History', () => {
    for (const path of [
      '/en/library',
      '/en/library/watch-later',
      '/en/library/liked',
      '/en/library/saved-posts',
      '/en/history',
    ]) {
      expect(currentTabHref(path, '/en', enTabs)).toBe('/en/library');
    }
    expect(currentTabHref('/en', '/en', enTabs)).toBe('/en/');
    expect(currentTabHref('/en/explore', '/en', enTabs)).toBe('/en/explore');
    expect(currentTabHref('/en/subscriptions', '/en', enTabs)).toBe('/en/subscriptions');
    expect(currentTabHref('/en/history-other', '/en', enTabs)).toBeUndefined();
    expect(matchNavPath('/en/history-other', '/en', '/en/history')).toBe(false);
  });

  it('highlights You on the phone tab bar on /en/history and /ar/history while keeping History active in the sidebar', () => {
    mockLang = 'en';
    mockPathname = '/en/history';
    const { container, rerender } = render(<AppShell />);
    const tabbarEn = container.querySelector('nav.tabbar') as HTMLElement;
    const railEn = container.querySelector('nav.nv-panel') as HTMLElement;
    expect(within(tabbarEn).getByRole('link', { name: 'You' })).toHaveAttribute('aria-current', 'page');
    expect(within(railEn).getByRole('link', { name: 'History' })).toHaveAttribute('aria-current', 'page');
    expect(within(railEn).getByTestId('nav-you')).not.toHaveAttribute('aria-current');

    mockLang = 'ar';
    mockPathname = '/ar/history';
    rerender(<AppShell />);
    const tabbarAr = container.querySelector('nav.tabbar') as HTMLElement;
    const railAr = container.querySelector('nav.nv-panel') as HTMLElement;
    expect(within(tabbarAr).getByRole('link', { name: 'أنت' })).toHaveAttribute('aria-current', 'page');
    expect(within(railAr).getByRole('link', { name: 'السجل' })).toHaveAttribute('aria-current', 'page');
    expect(within(railAr).getByTestId('nav-you')).not.toHaveAttribute('aria-current');
  });
});
