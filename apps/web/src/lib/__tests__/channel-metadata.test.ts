/**
 * Channel page metadata: the canonical uses the same origin rule as every page (originFromHost), and a
 * channel without an avatar still has a share image (its openGraph replaces the root layout's).
 */
jest.mock('next/headers', () => ({
  headers: async () => new Map([['host', 'localhost:3001'], ['x-forwarded-proto', 'https']]),
}));

import type { Channel } from '@al-ummah/shared-types';
import { buildChannelMetadata } from '../channel-metadata';
import { channelPicturesVersion } from '@/lib/share-card/layout';

const channel = (extra: Partial<Channel> = {}) => ({ id: 'ch_1', name: 'Test Channel', handle: 'testchannel', description: '', ...extra }) as unknown as Channel;

describe('buildChannelMetadata', () => {
  it('canonical on the request host by originFromHost (http for localhost, whatever x-forwarded-proto says)', async () => {
    const meta = await buildChannelMetadata(channel(), 'en');
    expect(String(meta.alternates?.canonical)).toMatch(/^http:\/\/localhost:3001\/en\//);
  });

  it('the title is the channel name for the "| site" template; the site\'s own channel does not repeat the name', async () => {
    expect((await buildChannelMetadata(channel(), 'en')).title).toBe('Test Channel');
    const own = channel({ name: 'Al Ummah Now', nameLocalized: { en: 'Al Ummah Now', ar: 'الأمة الآن' } } as Partial<Channel>);
    expect((await buildChannelMetadata(own, 'en')).title).toEqual({ absolute: 'Al Ummah Now' });
    expect((await buildChannelMetadata(own, 'ar')).title).toEqual({ absolute: 'الأمة الآن' });
  });

  it('no avatar or cover: the site\'s 1200x630 brand card, large preview', async () => {
    const meta = await buildChannelMetadata(channel(), 'en');
    expect(meta.openGraph?.images).toEqual([{ url: '/brand/og-mosque-night.jpg', width: 1200, height: 630, type: 'image/jpeg', alt: 'Test Channel' }]);
    expect(meta.twitter).toMatchObject({ card: 'summary_large_image', images: ['/brand/og-mosque-night.jpg'] });
  });

  it('an avatar: the channel\'s 1200x630 card (never the square avatar, which gets the small side preview), versioned by its pictures', async () => {
    const meta = await buildChannelMetadata(channel({ avatarUrl: 'https://cdn.example/a.jpg' } as Partial<Channel>), 'ar');
    // the Arabic page's card is mirrored (logo at the right); ?v= changes with the avatar or banner
    const card = `http://localhost:3001/og/c/ch_1.jpg?v=${channelPicturesVersion('https://cdn.example/a.jpg', undefined)}&lang=ar`;
    expect(meta.openGraph?.images).toEqual([{ url: card, secureUrl: card, width: 1200, height: 630, type: 'image/jpeg', alt: 'Test Channel' }]);
    expect(meta.twitter).toMatchObject({ card: 'summary_large_image', site: '@alummahnow', images: [card] });
    expect(meta.openGraph).toMatchObject({ type: 'profile', locale: 'ar_AR', alternateLocale: ['en_US'] });
  });

  it('a new avatar or banner is a new card URL; a fresh signature on the same picture is not', async () => {
    const url = async (avatarUrl: string, coverUrl?: string) => (await buildChannelMetadata(channel({ avatarUrl, coverUrl } as Partial<Channel>), 'en')).twitter?.images;
    const first = await url('https://vz-1.b-cdn.net/a.jpg?token=x&expires=1');
    expect(await url('https://vz-1.b-cdn.net/a.jpg?token=y&expires=2')).toEqual(first);
    expect(await url('https://vz-1.b-cdn.net/b.jpg')).not.toEqual(first);
    expect(await url('https://vz-1.b-cdn.net/a.jpg', 'https://vz-1.b-cdn.net/c.jpg')).not.toEqual(first);
  });

  it('only a cover banner: still the channel\'s card', async () => {
    const meta = await buildChannelMetadata(channel({ coverUrl: 'https://cdn.example/c.jpg' } as Partial<Channel>), 'en');
    expect(meta.twitter?.images).toEqual([`http://localhost:3001/og/c/ch_1.jpg?v=${channelPicturesVersion(undefined, 'https://cdn.example/c.jpg')}`]);
  });
});
