/**
 * @jest-environment node
 *
 * /{locale}/live/{id} link preview (wiki AUN-SOCIAL): the stream's own title, URL and its channel's
 * 1200x630 card, so a shared live link shows the channel rather than the site's card pointing home.
 */
import { generateMetadata } from '../page';
import { loadPublicLiveStream } from '@/lib/embed/content';
import { loadChannelById } from '@/lib/channel-loaders';

jest.mock('react', () => ({ ...jest.requireActual('react'), cache: <T,>(fn: T) => fn }));
jest.mock('@/lib/logger-server', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('next/headers', () => ({ headers: async () => new Map([['host', 'videos.alummahnow.net']]) }));
jest.mock('next/navigation', () => ({ notFound: jest.fn(() => { throw new Error('NEXT_NOT_FOUND'); }) }));
jest.mock('@/components/live/LiveWatch', () => ({ LiveWatch: () => null }));
jest.mock('@/lib/embed/content', () => ({ loadPublicLiveStream: jest.fn() }));
jest.mock('@/lib/channel-loaders', () => ({ loadChannelById: jest.fn() }));

const stream = loadPublicLiveStream as jest.Mock;
const channel = loadChannelById as jest.Mock;
const ID = '0b7f8a2e-1c1d-4c55-9d6f-2f3a4b5c6d7e';
const params = (locale: string, id = ID) => ({ params: Promise.resolve({ locale, id }) });
const O = 'https://videos.alummahnow.net';

describe('live page metadata', () => {
  beforeEach(() => jest.clearAllMocks());

  it("a public stream: its title, its own URL and its channel's card", async () => {
    stream.mockResolvedValue({ id: ID, title: 'Friday khutbah', channelId: 'c1', status: 'live' });
    channel.mockResolvedValue({ id: 'c1', name: 'Noor', avatarUrl: 'https://img/a.jpg', coverUrl: null });
    const meta = await generateMetadata(params('en'));
    const og = meta.openGraph as { url?: string; title?: string; images?: Array<{ url: string; width: number; height: number }> };
    expect(og.url).toBe(`${O}/en/live/${ID}`);
    expect(og.title).toBe('Friday khutbah');
    expect(og.images?.[0]).toMatchObject({ width: 1200, height: 630 });
    const card = og.images?.[0]?.url ?? '';
    expect(card.startsWith(`${O}/og/c/c1.jpg?v=`)).toBe(true);
    expect(card.slice(`${O}/og/c/c1.jpg?v=`.length)).toMatch(/^[0-9a-z]+$/);
    expect(meta.twitter).toMatchObject({ card: 'summary_large_image', images: [og.images?.[0]?.url] });
    expect(meta.description).toBe('Live · Noor');
  });

  it('a recording of several channels names them all (AUN-958)', async () => {
    stream.mockResolvedValue({ id: ID, title: 'An evening together', channelId: 'c1', status: 'ended', collaborators: [{ id: 'c2', name: 'Circle', nameLocalized: { ar: 'حلقة' } }] });
    channel.mockResolvedValue({ id: 'c1', name: 'Noor', nameLocalized: { ar: 'نور' } });
    expect((await generateMetadata(params('en'))).description).toBe('Live · Noor and Circle');
    expect((await generateMetadata(params('ar'))).description).toContain('نور وحلقة');
  });

  it('Arabic: the Arabic URL, the Arabic channel card and name', async () => {
    stream.mockResolvedValue({ id: ID, title: 'خطبة الجمعة', channelId: 'c1', status: 'live' });
    channel.mockResolvedValue({ id: 'c1', name: 'Noor', nameLocalized: { ar: 'نور' }, coverUrl: 'https://img/b.jpg' });
    const meta = await generateMetadata(params('ar'));
    const og = meta.openGraph as { url?: string; images?: Array<{ url: string }> };
    expect(og.url).toBe(`${O}/ar/live/${ID}`);
    const card = og.images?.[0]?.url ?? '';
    expect(card.startsWith(`${O}/og/c/c1.jpg?v=`)).toBe(true);
    expect(card.slice(`${O}/og/c/c1.jpg?v=`.length)).toMatch(/^[0-9a-z]+&lang=ar$/);
    expect(meta.description).toContain('نور');
  });

  it("a channel without pictures: the site's card, as on the channel page", async () => {
    stream.mockResolvedValue({ id: ID, title: 'Q&A', channelId: 'c1', status: 'scheduled' });
    channel.mockResolvedValue({ id: 'c1', name: 'Noor' });
    const meta = await generateMetadata(params('en'));
    expect((meta.openGraph as { images?: Array<{ url: string }> }).images?.[0]?.url).toBe('/brand/og-mosque-night.jpg');
  });

  it('a stream nobody may see, or a malformed id: the generic title only, no stream facts', async () => {
    stream.mockResolvedValue(null);
    const hidden = await generateMetadata(params('en'));
    expect(hidden.openGraph).toBeUndefined();
    expect(hidden.title).toEqual({ absolute: 'Live | Al Ummah Now' });
    const bad = await generateMetadata(params('en', '../x'));
    expect(bad.openGraph).toBeUndefined();
    expect(stream).toHaveBeenCalledTimes(1);
  });
});
