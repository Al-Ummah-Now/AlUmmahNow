/** Shorts in the tab bar and the menu, and Explore in More on a phone (wiki AUN-FEED-RANKING §10.3). */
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

import { AppShell } from '../AppShell';

const draw = (lang: 'en' | 'ar', path: string) => {
  mockLang = lang;
  mockPathname = `/${lang}${path}`;
  const { container } = render(<AppShell />);
  return { bar: container.querySelector<HTMLElement>('nav.tabbar')!, menu: container.querySelector<HTMLElement>('nav.nv-panel')! };
};
// .aun-more: the header's own buttons, in the menu only while larger text has taken them out of the header
const names = (links: HTMLElement[]) => links.map((link) => link.textContent);

describe('Shorts in the bar and the menu', () => {
  it.each([
    ['en', ['Home', 'Shorts', 'Subscriptions', 'You'], ['Home', 'Shorts', 'Explore', 'Subscriptions']],
    ['ar', ['الرئيسية', 'المقاطع القصيرة', 'الاشتراكات', 'أنت'], ['الرئيسية', 'المقاطع القصيرة', 'استكشف', 'الاشتراكات']],
  ] as const)('%s: the bar on a phone, and the order of the menu', (lang, onPhone, inMenu) => {
    const { bar, menu } = draw(lang, '/');
    const tabs = within(bar).getAllByRole('link');
    expect(names(tabs.filter((tab) => !tab.classList.contains('tb-wide')))).toEqual(onPhone);
    expect(names(tabs.filter((tab) => tab.classList.contains('tb-wide')))).toEqual([inMenu[2]]);
    expect(names(within(menu).getAllByRole('link').filter((link) => link.classList.contains('nv') && !link.classList.contains('aun-more'))).slice(0, 4)).toEqual(inMenu);
    expect(within(bar).getByRole('link', { name: onPhone[1] })).toHaveAttribute('href', `/${lang}/shorts/newest`);
  });

  it('Explore is the first entry of More: what the bar has is left out there', () => {
    const { menu } = draw('en', '/');
    const inMore = within(menu).getAllByRole('link').filter((link) => link.classList.contains('nv') && !link.classList.contains('nv-in-bar') && !link.classList.contains('aun-more'));
    expect(inMore[0]).toHaveTextContent('Explore');
  });

  it.each(['/shorts', '/shorts/abc'])('Shorts is the current button on %s', (path) => {
    const { bar, menu } = draw('en', path);
    for (const nav of [bar, menu]) expect(names(within(nav).getAllByRole('link').filter((link) => link.getAttribute('aria-current')))).toEqual(['Shorts']);
  });

  it('More is the current button on Explore', () => {
    expect(within(draw('en', '/explore').bar).getByTestId('nav-more-tab')).toHaveAttribute('aria-current', 'page');
    expect(within(draw('en', '/subscriptions').bar).getByTestId('nav-more-tab')).not.toHaveAttribute('aria-current');
  });
});
