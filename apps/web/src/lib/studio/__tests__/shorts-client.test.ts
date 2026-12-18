import { createShortExtraction, deleteShortExtraction, getShortExtraction, listShortExtractions, markSuggestionExtracted, retryShortExtraction, ShortsRequestError } from '../shorts-client';

jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthToken: jest.fn(async () => 'tok') }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test/' }));

const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as Response;
const fetchMock = jest.fn();
beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});
const sent = (n = 0) => ({ url: fetchMock.mock.calls[n][0] as string, init: fetchMock.mock.calls[n][1] as RequestInit & { headers: Record<string, string> } });

describe('shorts-client', () => {
  it.each([
    ['create', () => createShortExtraction('c1', 'v1', { startSec: 1, endSec: 10, title: 't' }), 'POST', '/api/studio/projects/v1/shorts'],
    ['list', () => listShortExtractions('c1', 'v1'), 'GET', '/api/studio/projects/v1/shorts'],
    ['get', () => getShortExtraction('c1', 'v1', 'e1'), 'GET', '/api/studio/projects/v1/shorts/e1'],
    ['retry', () => retryShortExtraction('c1', 'v1', 'e1'), 'POST', '/api/studio/projects/v1/shorts/e1/retry'],
    ['delete', () => deleteShortExtraction('c1', 'v1', 'e1'), 'DELETE', '/api/studio/projects/v1/shorts/e1'],
  ])('%s sends the channelId header', async (_, run, method, path) => {
    fetchMock.mockResolvedValue(reply(200, { success: true, data: { items: [] } }));
    await run();
    const { url, init } = sent();
    expect(url).toBe(`https://api.test${path}`);
    expect(init.method).toBe(method);
    expect(init.headers.channelId).toBe('c1');
    expect(init.headers.Authorization).toBe('Bearer tok');
  });

  it('throws the API code', async () => {
    fetchMock.mockResolvedValue(reply(402, { success: false, code: 'upgrade_required' }));
    await expect(createShortExtraction('c1', 'v1', { startSec: 1, endSec: 10, title: 't' })).rejects.toMatchObject({ code: 'upgrade_required', status: 402 });
    await expect(createShortExtraction('c1', 'v1', { startSec: 1, endSec: 10, title: 't' })).rejects.toBeInstanceOf(ShortsRequestError);
  });

  it('marks a suggestion, and ignores a feature that is off', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { success: true, data: {} }));
    await expect(markSuggestionExtracted('c1', 's1', 'short9')).resolves.toBe(true);
    expect(sent().url).toBe('https://api.test/api/studio/short-suggestions/s1/extracted');
    expect(JSON.parse(String(sent().init.body))).toEqual({ shortVideoId: 'short9' });
    expect(sent().init.headers.channelId).toBe('c1');
    fetchMock.mockResolvedValueOnce(reply(404, { success: false, code: 'feature_off' }));
    await expect(markSuggestionExtracted('c1', 's1', 'short9')).resolves.toBe(false);
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await expect(markSuggestionExtracted('c1', 's1', 'short9')).resolves.toBe(false);
  });
});
