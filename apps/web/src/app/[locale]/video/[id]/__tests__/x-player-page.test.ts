/**
 * @jest-environment node
 *
 * "Share to X" sends the watch or Shorts page with ?card=player: those pages' own metadata swaps the
 * layout's large image card for the X player card. Every other URL adds nothing, and a Short's
 * /video/{id} redirect keeps the variant.
 */
jest.mock('react', () => ({ ...jest.requireActual('react'), cache: <T,>(fn: T) => fn }));
jest.mock('next/headers', () => ({ headers: async () => new Map([['host', 'videos.alummahnow.net']]) }));
jest.mock('next/navigation', () => ({ permanentRedirect: jest.fn(() => { throw new Error('redirect'); }) }));
jest.mock('@/lib/embed/content', () => ({ ...jest.requireActual('@/lib/embed/content'), loadPublicVideo: jest.fn() }));
jest.mock('@/components/video/WatchSkeletonSlot', () => ({ WatchSkeletonSlot: () => null }));

import { permanentRedirect } from 'next/navigation';
import VideoViewPage, { generateMetadata as videoMetadata } from '../page';
import { generateMetadata as shortMetadata } from '../../../shorts/[id]/page';
import { loadPublicVideo, toEmbedVideo } from '@/lib/embed/content';

const load = loadPublicVideo as jest.Mock;
const redirect = permanentRedirect as unknown as jest.Mock;
const MP4 = 'https://media.alummahnow.net/pub/vid1/rev/video.mp4';
const args = (id: string, query: Record<string, string>, locale = 'en') => ({
  params: Promise.resolve({ locale, id }),
  searchParams: Promise.resolve(query),
});

describe('the ?card=player variant ("Share to X")', () => {
  beforeEach(() => jest.clearAllMocks());

  it('a video: the X player card with its stream and twitter:image; canonical and og stay the layout\'s', async () => {
    load.mockResolvedValue(toEmbedVideo({ id: 'vid1', title: 'T', playUrl: 'https://vz/t/vid1/playlist.m3u8', isPublic: true, contentUrl: MP4, thumbnailUrl: 'https://img/x.jpg' }));
    const meta = await videoMetadata(args('vid1', { card: 'player' }, 'ar'));
    expect(meta.twitter).toMatchObject({
      card: 'player',
      players: [{ playerUrl: 'https://videos.alummahnow.net/embed/v/vid1?autoplay=1&lang=ar', streamUrl: MP4, width: 1280, height: 720 }],
      images: [expect.stringMatching(/^https:\/\/videos\.alummahnow\.net\/og\/v\/vid1\.jpg/)],
    });
    expect(meta).not.toHaveProperty('alternates');
    expect(meta).not.toHaveProperty('openGraph');
  });

  it('a Short on /shorts/{id}: a 9:16 player', async () => {
    load.mockResolvedValue(toEmbedVideo({ id: 'sh1', title: 'S', playUrl: 'https://vz/t/sh1/playlist.m3u8', isPublic: true, isShort: true, width: 720, height: 1280 }));
    const meta = await shortMetadata(args('sh1', { card: 'player' }));
    // no public MP4 yet: the stream is our stable /media/v/<id>.mp4
    expect(meta.twitter).toMatchObject({
      card: 'player',
      players: [{ playerUrl: 'https://videos.alummahnow.net/embed/v/sh1?autoplay=1', streamUrl: 'https://videos.alummahnow.net/media/v/sh1.mp4', width: 405, height: 720 }],
    });
    expect(meta.other).toMatchObject({ 'twitter:player:stream:content_type': 'video/mp4' });
  });

  it('the plain URL, another card value, a bad id or a video nobody may see: nothing', async () => {
    load.mockResolvedValue(null);
    expect(await videoMetadata(args('vid1', {}))).toEqual({});
    expect(await videoMetadata(args('vid1', { card: 'summary' }))).toEqual({});
    expect(await videoMetadata(args('../x', { card: 'player' }))).toEqual({});
    expect(await shortMetadata(args('priv1', { card: 'player' }))).toEqual({});
  });

  it("a Short's /video/{id}?card=player goes to /shorts/{id} with the variant and start time", async () => {
    load.mockResolvedValue(toEmbedVideo({ id: 'sh1', title: 'S', playUrl: 'https://vz/t/sh1/playlist.m3u8', isPublic: true, isShort: true }));
    await expect(VideoViewPage(args('sh1', { card: 'player', t: '12' }))).rejects.toThrow('redirect');
    expect(redirect).toHaveBeenCalledWith('/en/shorts/sh1?t=12&card=player');
    await expect(VideoViewPage(args('sh1', {}))).rejects.toThrow('redirect');
    expect(redirect).toHaveBeenLastCalledWith('/en/shorts/sh1');
  });
});
