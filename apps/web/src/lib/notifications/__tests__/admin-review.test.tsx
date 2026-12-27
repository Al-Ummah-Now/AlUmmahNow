/** A reviewer's "Video to review" opens the held item on the admin site of this site's brand and environment. */
import { render, screen } from '@testing-library/react';
import type { NotificationItem } from '@al-ummah/shared-types';
import { NotificationRow } from '@/components/notifications/NotificationRow';
import { adminReviewUrl } from '../admin-review';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS, lang: 'ar', locale: 'ar', dir: 'rtl', isRTL: true }),
}));

describe('adminReviewUrl', () => {
  it.each([
    ['/en/moderation/review/r-1', 'videos.alummahnow.net', 'https://admin.alummahnow.net/moderation/review/r-1'],
    ['/ar/moderation/review/r-1', 'videos.qa.alummahnow.net', 'https://admin.qa.alummahnow.net/moderation/review/r-1'],
    ['/moderation/review/r-1', 'VIDEOS.stage.alummahnow.net:443', 'https://admin.stage.alummahnow.net/moderation/review/r-1'],
  ])('%s on %s', (path, host, url) => expect(adminReviewUrl(path, host)).toBe(url));

  it.each([
    ['/en/moderation/review', 'videos.alummahnow.net'],
    ['/en/moderation/review/a/b', 'videos.alummahnow.net'],
    ['/en/moderation/review/..%2Fusers', 'videos.alummahnow.net'],
    ['/en/moderation/review/a%0d%0ab', 'videos.alummahnow.net'],
    ['/en/video/r-1', 'videos.alummahnow.net'],
    ['/en/moderation/review/r-1', 'localhost:3001'],
    ['/en/moderation/review/r-1', 'evil.example'],
    ['/en/moderation/review/r-1', null],
  ])('nothing for %s on %s', (path, host) => expect(adminReviewUrl(path, host)).toBeNull());
});

it('the bell gives the link to the browser, which can leave the site', () => {
  const item: NotificationItem = {
    id: 'n1', category: 'account', notificationType: 'system', notificationKey: 'reviewNeeded',
    params: { videoTitle: 'Tafsir', escalated: 0 }, actionUrl: '/moderation/review/r-1', isRead: false, createdAt: new Date().toISOString(),
  };
  render(<ul><NotificationRow item={item} /></ul>);
  const link = screen.getByRole('link');
  expect(link.getAttribute('href')).toBe('/ar/moderation/review/r-1');
});
