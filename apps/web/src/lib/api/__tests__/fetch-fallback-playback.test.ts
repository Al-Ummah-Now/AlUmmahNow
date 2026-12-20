/**
 * fetchFallbackPlayback reports a failed source with what the player saw (owner 2026-12-20: "always
 * record the request and response"): POST /api/videos/:id/playback with the status and the redacted
 * capture, and the browser's user agent so the API can tell a viewer from a bot.
 */
import { fetchFallbackPlayback } from '../videos';
import { apiRequestServer } from '../api-client';

jest.mock('../api-client', () => ({
  apiRequestServer: jest.fn(async () => ({ sources: [] })),
  apiRequestServerResult: jest.fn(),
  buildApiUrl: jest.fn((path: string) => `https://api.example.com${path}`),
}));
jest.mock('../server-auth', () => ({ getServerAuthContext: jest.fn(async () => null) }));
jest.mock('@/lib/logger-server', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
const mockCf: { verifiedBotCategory?: string } = {};
jest.mock('@opennextjs/cloudflare', () => ({ getCloudflareContext: async () => ({ cf: mockCf }) }));
jest.mock('next/headers', () => ({ headers: async () => new Headers({ 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1.15' }) }));

const ID = '00000000-0000-4000-8000-000000000001';
const capture = {
  at: '2026-12-20T10:00:00.000Z',
  request: { method: 'GET', url: 'https://vz-x.b-cdn.net/[signed, expires 2026-12-20T16:00:00.000Z, valid at request: yes]/v/playlist.m3u8' },
  response: { status: 403, statusText: 'Forbidden', headers: { 'server': 'BunnyCDN' }, body: '403 Forbidden', timingMs: 80 },
};

describe('fetchFallbackPlayback', () => {
  beforeEach(() => (apiRequestServer as jest.Mock).mockClear());

  it('POSTs the reason, status and capture with the viewer user agent', async () => {
    await fetchFallbackPlayback(ID, 'manifest_4xx', true, ['bunny'], capture);
    const req = (apiRequestServer as jest.Mock).mock.calls[0][0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe(`https://api.example.com/api/videos/${ID}/playback`);
    expect(req.body).toEqual({ exclude: 'bunny', reason: 'manifest_4xx', status: 403, capture });
    expect(req.headers).toEqual({ 'X-AUN-Viewer-UA': 'Mozilla/5.0 (Macintosh) Safari/605.1.15' });
  });

  it("passes on Cloudflare's verified-bot category for the caller", async () => {
    mockCf.verifiedBotCategory = 'Page Preview';
    await fetchFallbackPlayback(ID, 'manifest_4xx', true, ['bunny'], null);
    delete mockCf.verifiedBotCategory;
    expect((apiRequestServer as jest.Mock).mock.calls[0][0].headers).toEqual({
      'X-AUN-Viewer-UA': 'Mozilla/5.0 (Macintosh) Safari/605.1.15',
      'X-AUN-Viewer-Bot': 'Page Preview',
    });
  });

  it('sends no status for an opaque failure and leaves out an oversized capture', async () => {
    const opaque = { ...capture, response: { status: null, headers: {}, opaque: true } };
    await fetchFallbackPlayback(ID, 'cors', true, ['bunny'], opaque);
    expect((apiRequestServer as jest.Mock).mock.calls[0][0].body).toEqual({ exclude: 'bunny', reason: 'cors', capture: opaque });
    const huge = { ...capture, response: { ...capture.response, body: 'x'.repeat(13_000) } };
    await fetchFallbackPlayback(ID, 'manifest_4xx', true, ['bunny'], huge);
    expect((apiRequestServer as jest.Mock).mock.calls[1][0].body).toEqual({ exclude: 'bunny', reason: 'manifest_4xx', status: 403 });
  });

  it('refuses a bad id or reason without calling the API', async () => {
    expect(await fetchFallbackPlayback('../x', 'manifest_4xx', true, ['bunny'])).toBeNull();
    expect(await fetchFallbackPlayback(ID, 'Bad Reason', true, ['bunny'])).toBeNull();
    expect(apiRequestServer).not.toHaveBeenCalled();
  });
});
