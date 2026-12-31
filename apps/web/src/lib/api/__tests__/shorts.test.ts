/** The Shorts for cards: pictures that do not expire in a tab left open, and what a viewer blocked (wiki AUN-FEED-RANKING §10.2). */
jest.mock('@/lib/logger-server', () => ({ logger: { warn: jest.fn(), error: jest.fn() } }));
jest.mock('@/lib/viewer-blocks/server', () => ({ viewerBlockHeaders: jest.fn(async () => ({ 'X-Viewer-Blocks': 'channel:c9' })) }));
jest.mock('@/lib/brand', () => ({ pageBrand: () => jest.requireActual('@al-ummah/tenancy').DEFAULT_BRAND }));

import { getHomeShorts, getShortsPage } from '../shorts';

const poster = 'https://vz-1.b-cdn.net/bcdn_token=abc&expires=1700000000/s1/thumbnail.jpg';
const mockFetch = jest.fn();

beforeEach(() => {
  mockFetch.mockReset().mockResolvedValue({ ok: true, json: async () => ({ items: [{ id: 's1', title: 'One hadith', poster, channelId: 'c1' }], next: 's1' }) });
  global.fetch = mockFetch as unknown as typeof fetch;
});

it('gives the picture that stays, for the row and for every page', async () => {
  expect((await getHomeShorts())?.[0]?.thumbnailUrl).toBe('/thumb/s1.jpg');
  const page = await getShortsPage('s0');
  expect(page?.data[0]?.thumbnailUrl).toBe('/thumb/s1.jpg');
  expect(JSON.stringify(page)).not.toContain('bcdn_token');
  expect(page?.cursor).toBe('s1');
});

it("asks with the viewer's blocks, from the place it was given", async () => {
  await getShortsPage('s0');
  const [url, init] = mockFetch.mock.calls[0];
  expect(String(url)).toMatch(/\/api\/v1\/shorts\?limit=20&after=s0$/);
  expect(init.headers).toMatchObject({ 'X-Viewer-Blocks': 'channel:c9' });
});

it('is null when the API fails', async () => {
  mockFetch.mockResolvedValueOnce({ ok: false, status: 503 });
  expect(await getHomeShorts()).toBeNull();
  mockFetch.mockRejectedValueOnce(new Error('down'));
  expect(await getShortsPage()).toBeNull();
});
