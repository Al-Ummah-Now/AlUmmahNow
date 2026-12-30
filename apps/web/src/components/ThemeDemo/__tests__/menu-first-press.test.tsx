/** The menu opens on a press made before the page's first effects have run, and a new page closes it. */
import React, { useLayoutEffect } from 'react';
import { render, screen } from '@testing-library/react';

let mockPathname = '/en/history';
const mockLang: string = 'en';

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

import { AppShell } from '../AppShell';

const menu = () => screen.getByTestId('nav-drawer-toggle');

function Pressed() {
  useLayoutEffect(() => { menu().click(); }, []);
  return <AppShell />;
}

it('stays open after a press before the first effects, and closes on a new page', () => {
  const { rerender } = render(<Pressed />);
  expect(menu()).toHaveAttribute('aria-expanded', 'true');
  mockPathname = '/en/explore';
  rerender(<Pressed />);
  expect(menu()).toHaveAttribute('aria-expanded', 'false');
});
