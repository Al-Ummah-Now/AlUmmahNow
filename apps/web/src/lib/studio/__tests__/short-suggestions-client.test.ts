import { parseShortQuery } from '../shorts';
import {
  bulkDismissShortSuggestions,
  dismissShortSuggestion,
  extractShortHref,
  getShortSuggestSettings,
  getVideoShortSuggestions,
  listChannelShortSuggestions,
  requestShortSuggestions,
  saveShortSuggestSettings,
  ShortSuggestionsRequestError,
} from '../short-suggestions-client';

jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthToken: jest.fn(async () => 'tok') }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test/' }));

const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as Response;
const fetchMock = jest.fn();
beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});
const sent = (n = 0) => ({ url: fetchMock.mock.calls[n][0] as string, init: fetchMock.mock.calls[n][1] as RequestInit & { headers: Record<string, string> } });

describe('short-suggestions-client', () => {
  it.each([
    ['request', () => requestShortSuggestions('c1', 'v1'), 'POST', '/api/studio/projects/v1/short-suggestions', { force: false }],
    ['regenerate', () => requestShortSuggestions('c1', 'v1', { force: true }), 'POST', '/api/studio/projects/v1/short-suggestions', { force: true }],
    ['get', () => getVideoShortSuggestions('c1', 'v1'), 'GET', '/api/studio/projects/v1/short-suggestions', undefined],
    ['get with dismissed', () => getVideoShortSuggestions('c1', 'v1', true), 'GET', '/api/studio/projects/v1/short-suggestions?includeDismissed=1', undefined],
    ['list', () => listChannelShortSuggestions('c1', { status: 'new', minSec: 60, maxSec: 120, sort: 'recent', cursor: 'abc', limit: 20 }), 'GET', '/api/studio/short-suggestions?status=new&minSec=60&maxSec=120&sort=recent&cursor=abc&limit=20', undefined],
    ['list without filters', () => listChannelShortSuggestions('c1', { cursor: null }), 'GET', '/api/studio/short-suggestions', undefined],
    ['dismiss', () => dismissShortSuggestion('c1', 's/1'), 'POST', '/api/studio/short-suggestions/s%2F1/dismiss', undefined],
    ['bulk dismiss', () => bulkDismissShortSuggestions('c1', ['a', 'b']), 'POST', '/api/studio/short-suggestions/bulk-dismiss', { ids: ['a', 'b'] }],
    ['settings', () => getShortSuggestSettings('c1'), 'GET', '/api/studio/short-suggest-settings', undefined],
    ['save settings', () => saveShortSuggestSettings('c1', { auto: true, includePrivate: false }), 'PUT', '/api/studio/short-suggest-settings', { auto: true, includePrivate: false }],
  ])('%s sends the channelId header', async (_, run, method, path, body) => {
    fetchMock.mockResolvedValue(reply(200, { success: true, data: { items: [], nextCursor: null, dismissed: 2 } }));
    await run();
    const { url, init } = sent();
    expect(url).toBe(`https://api.test${path}`);
    expect(init.method).toBe(method);
    expect(init.headers.channelId).toBe('c1');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(init.body === undefined ? undefined : JSON.parse(String(init.body))).toEqual(body);
  });

  it('throws the API code with its facts (402 allowance)', async () => {
    fetchMock.mockResolvedValue(reply(402, { success: false, code: 'shorts_suggest_quota', limitMinutes: 600, usedMinutes: 590, resetsAt: '2027-01-01T00:00:00.000Z' }));
    const error = await requestShortSuggestions('c1', 'v1').catch((e) => e);
    expect(error).toBeInstanceOf(ShortSuggestionsRequestError);
    expect(error).toMatchObject({ code: 'shorts_suggest_quota', status: 402, extra: { limitMinutes: 600, usedMinutes: 590, resetsAt: '2027-01-01T00:00:00.000Z' } });
  });

  it('retries once with a fresh token on 401', async () => {
    fetchMock.mockResolvedValueOnce(reply(401, {})).mockResolvedValueOnce(reply(200, { success: true, data: { run: null, suggestions: [] } }));
    await expect(getVideoShortSuggestions('c1', 'v1')).resolves.toEqual({ run: null, suggestions: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('builds the canonical Epic 1 deep link that parseShortQuery reads', () => {
    const suggestion = { id: '0b5e3c1a-6f4d-4f2b-9a51-2b0d7a1c9e10', startSec: 754.5, endSec: 842, titleEn: 'Why we pray Duha & more', titleAr: 'لماذا نصلي الضحى' };
    const en = extractShortHref({ locale: 'en', channelId: 'c 1', videoId: 'v1', suggestion, lang: 'en' });
    expect(en).toBe('/en/studio/c%201/content/videos/v1/extract-short?start=754.5&end=842&title=Why%20we%20pray%20Duha%20%26%20more&suggestionId=0b5e3c1a-6f4d-4f2b-9a51-2b0d7a1c9e10');
    const ar = extractShortHref({ locale: 'ar', channelId: 'c1', videoId: 'v1', suggestion, lang: 'ar' });
    const query = parseShortQuery(new URL(ar, 'https://x.test').searchParams, 3600);
    expect(query.range).toEqual({ startSec: 754.5, endSec: 842 });
    expect(query.title).toBe('لماذا نصلي الضحى');
    expect(query.suggestionId).toBe('0b5e3c1a-6f4d-4f2b-9a51-2b0d7a1c9e10');
  });
});
