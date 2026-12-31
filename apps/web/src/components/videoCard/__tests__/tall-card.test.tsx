/** A tall card shows no channel, and a screen reader hears it last, inside the card's link (wiki AUN-FEED-RANKING §10.5). */
import React from 'react';
import { render, screen } from '@testing-library/react';
import VideoCard from '../index';
import type { VideoObject } from '@al-ummah/shared-types';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang === 'ar'
      ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS
      : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLang,
    locale: mockLang,
    isRTL: mockLang === 'ar',
  }),
}));
jest.mock('@/components/library/VideoCardMenu', () => ({ VideoCardMenu: () => null }));
jest.mock('@/components/common/AppLink', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));

const short = {
  id: 's1',
  title: 'One hadith',
  titleLocalized: { ar: 'حديث واحد' },
  channelId: 'c1',
  channelName: 'Noor',
  channelNameLocalized: { ar: 'نور' },
  thumbnailUrl: '/thumb/s1.jpg',
  views: 27,
  isShort: true,
} as unknown as VideoObject;

it.each([['en', 'Noor', /One hadith.*27.*Noor$/], ['ar', 'نور', /حديث واحد.*نور$/]] as const)('%s: the channel is in the link, for screen readers only', (lang, channel, name) => {
  mockLang = lang;
  render(<VideoCard {...short} tall />);
  const text = screen.getByText(channel);
  expect(text).toHaveClass('sr-only');
  expect(text.closest('a, button')).toBe(screen.getByTestId('video-card'));
  expect(screen.getByRole('link')).toHaveAccessibleName(name);
});

it('says nothing for a Short without a channel name', () => {
  mockLang = 'en';
  const { container } = render(<VideoCard {...short} channelName={undefined} channelNameLocalized={undefined} channelId="" tall />);
  expect(container.querySelector('.sr-only')).toBeNull();
});
