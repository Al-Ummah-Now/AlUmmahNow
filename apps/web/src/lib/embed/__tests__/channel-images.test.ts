/**
 * @jest-environment node
 *
 * The pictures a channel's share card is made from (2026-12-15, owner: "i see the avatar, but not the
 * cover in the preview"): the URLs the channel page itself loads.
 */
jest.mock('react', () => ({ ...jest.requireActual('react'), cache: <T,>(fn: T) => fn }));
jest.mock('@/lib/logger-server', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('@/lib/channel-design/card-colour', () => ({ channelCardColour: () => null }));

import { loadPublicChannelImages } from '../content';

describe('loadPublicChannelImages', () => {
  const realFetch = global.fetch;
  const realApi = process.env.API_URL;
  beforeAll(() => { process.env.API_URL = 'https://videos.api.example'; });
  afterAll(() => {
    global.fetch = realFetch;
    if (realApi === undefined) delete process.env.API_URL; else process.env.API_URL = realApi;
  });

  const answer = (body: unknown) => { global.fetch = jest.fn(async () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch; };

  it('collapses an imported `host//key` banner or avatar to the URL the channel page loads', async () => {
    answer({ id: 'c1', avatarUrl: 'https://images.alummahnow.net//a.jpg', coverUrl: ' https://images.alummahnow.net//legacy/c.png ' });
    expect(await loadPublicChannelImages('c1')).toMatchObject({ avatarUrl: 'https://images.alummahnow.net/a.jpg', coverUrl: 'https://images.alummahnow.net/legacy/c.png' });
  });

  it('no banner: an empty, blank or non-https value is none', async () => {
    for (const coverUrl of ['', '   ', 'http://images.alummahnow.net/c.jpg', null]) {
      answer({ id: 'c1', avatarUrl: 'https://images.alummahnow.net/a.jpg', coverUrl });
      const images = await loadPublicChannelImages('c1');
      expect(images?.avatarUrl).toBe('https://images.alummahnow.net/a.jpg');
      expect(images?.coverUrl).toBeUndefined();
    }
  });
});
