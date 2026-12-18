/** @jest-environment node */
import { scholarSlugForChannel } from '../lookup';

describe('scholarSlugForChannel', () => {
  afterEach(() => jest.restoreAllMocks());

  it('reads the current channel link from the CMS with a timeout', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, CMS_URL: 'https://cms.test' });
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(Response.json({ slug: 'aisha-rahman' }));

    expect(await scholarSlugForChannel('channel_1')).toBe('aisha-rahman');
    expect(fetchMock).toHaveBeenCalledWith('https://cms.test/api/public/v1/scholars/by-channel/channel_1', {
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal: expect.any(AbortSignal),
    });
  });
});
