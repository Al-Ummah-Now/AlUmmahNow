/**
 * #1919: getTranslations must always revalidate with the server (via HTTP ETag /
 * `cache: 'no-cache'`) rather than serving a stale 1-hour in-memory or Next.js
 * cache entry when React Query refetches (on mount, reconnect, or WS update).
 */
import {
  clearTranslationsCache,
  getCachedTranslations,
  getI18nConfig,
  getI18nMetadata,
  getTranslations,
} from '@/lib/api/i18n';
import type { TranslationData } from '@al-ummah/shared-types';

jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

function makeTranslationData(version: string, saveLabel: string): TranslationData {
  return {
    locale: 'en',
    version,
    updatedAt: '2026-04-01T00:00:00.000Z',
    translations: { common: { save: saveLabel } } as unknown as TranslationData['translations'],
    overrides: ['common.save'],
  };
}

describe('i18n API client in the browser', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    clearTranslationsCache();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    clearTranslationsCache();
  });

  it.each([
    ['config', getI18nConfig],
    ['metadata', getI18nMetadata],
  ] as const)('requests %s with no-cache', async (endpoint, read) => {
    const result = { version: '1.0.1' };
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, result }) });
    expect(await read()).toEqual(result);
    expect(global.fetch).toHaveBeenCalledWith(`https://api.test/api/i18n/${endpoint}`, {
      headers: { Accept: 'application/json' },
      cache: 'no-cache',
    });
  });

  it('fetches with cache: "no-cache" and picks up updated translations on a subsequent call without waiting an hour', async () => {
    const first = makeTranslationData('1.0.1', 'Save');
    const updated = makeTranslationData('1.0.2', 'Save Now');
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true, result: first }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true, result: updated }),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const initialResult = await getTranslations('en');
    expect(initialResult).toEqual(first);
    expect(getCachedTranslations('en')).toEqual(first);

    const secondResult = await getTranslations('en');
    expect(secondResult).toEqual(updated);
    expect(getCachedTranslations('en')).toEqual(updated);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init).toEqual({
        cache: 'no-cache',
        headers: { Accept: 'application/json' },
      });
      expect(init).not.toHaveProperty('next');
    }
  });

  it('records null in cache on 404 and still revalidates on the next call', async () => {
    const updated = makeTranslationData('1.0.3', 'Store Added');
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true, result: updated }),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    expect(await getTranslations('en')).toBeNull();
    expect(getCachedTranslations('en')).toBeNull();

    expect(await getTranslations('en')).toEqual(updated);
    expect(getCachedTranslations('en')).toEqual(updated);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('clears cached entries via clearTranslationsCache', async () => {
    const first = makeTranslationData('1.0.1', 'Save');
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true, result: first }),
    }) as unknown as typeof fetch;

    await getTranslations('en');
    expect(getCachedTranslations('en')).toEqual(first);

    clearTranslationsCache('en');
    expect(getCachedTranslations('en')).toBeNull();
  });
});
