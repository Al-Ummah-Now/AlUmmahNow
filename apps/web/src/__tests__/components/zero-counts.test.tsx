/**
 * #1628: counts that can be zero use the shared count wording (@al-ummah/shared-types
 * formatCountNoun): «لا يوجد مشتركون» / "No subscribers", never «٠ مشترك» or "0 subscribers", and
 * Arabic agreement for 1, 2, 3–10, 11–99 and the compact scale words. Channel tiles (Explore,
 * search).
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { ChannelTile } from '@/components/ChannelTile';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('next/image', () => ({ __esModule: true, default: () => <span /> }));
jest.mock('@/components/common/AppLink', () => ({ __esModule: true, default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => <a href={href} {...rest}>{children}</a> }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() } }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => {
    const isAr = mockLang === 'ar';
    return {
      t: isAr ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
      lang: mockLang,
      locale: mockLang,
      dir: isAr ? 'rtl' : 'ltr',
      isRTL: isAr,
    };
  },
}));

/** Spaces of any kind as one plain space (compact numbers may carry a no-break space) */
const sp = (s: string | null | undefined) => (s ?? '').replace(/[\s  ]+/g, ' ').trim();
const tile = (subscribersCount: number, videosCount = 0) =>
  render(<ChannelTile channel={{ id: 'c1', name: 'Al-Fajr Reminders', handle: 'alfajr', subscribersCount, videosCount } as never} />);

beforeEach(() => {
  mockLang = 'en';
});

describe('ChannelTile counts (#1628)', () => {
  it('a long name gets two balanced lines before the ellipsis, not a one-line cut', () => {
    tile(0);
    const name = screen.getByText('Al-Fajr Reminders');
    expect(name).toHaveClass('line-clamp-2', '[text-wrap:balance]');
    expect(name).not.toHaveClass('truncate');
    expect(name).toHaveAttribute('dir', 'auto');
  });

  it.each([
    [0, 'لا يوجد مشتركون'],
    [1, 'مشترك واحد'],
    [2, 'مشتركان'],
    [3, '٣ مشتركين'],
    [11, '١١ مشتركًا'],
    [4200, '٤٫٢ ألف مشترك'],
  ])('Arabic: %d subscribers read «%s»', (count, text) => {
    mockLang = 'ar';
    tile(count);
    const line = sp(screen.getByTestId('channel-tile').textContent);
    expect(line).toContain(text);
    expect(line).not.toMatch(/٠ مشترك/);
  });

  it.each([
    [0, 'No subscribers'],
    [1, '1 subscriber'],
    [1200, '1.2K subscribers'],
  ])('English: %d subscribers read "%s"', (count, text) => {
    tile(count);
    expect(sp(screen.getByTestId('channel-tile').textContent)).toContain(text);
  });

  it('a new channel reads «لا يوجد مشتركون، لا توجد مرئيات» / "No subscribers • No videos"', () => {
    mockLang = 'ar';
    const { unmount } = tile(0, 0);
    expect(sp(screen.getByTestId('channel-tile').textContent)).toMatch(/لا يوجد مشتركون،\s*لا توجد مرئيات/);
    unmount();
    mockLang = 'en';
    tile(0, 0);
    expect(sp(screen.getByTestId('channel-tile').textContent)).toMatch(/No subscribers\s*•\s*No videos/);
  });
});
