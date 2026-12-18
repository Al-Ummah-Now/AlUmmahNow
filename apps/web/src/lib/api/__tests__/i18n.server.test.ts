/**
 * @jest-environment node
 *
 * #1919: Cloudflare Workers reject `fetch(..., { cache: 'no-cache' })` unless
 * `cache_no_cache_enabled` is turned on. In server/Worker runtimes (where
 * `window` is undefined), getTranslations must pass `cache: 'no-store'`.
 */
import { clearTranslationsCache, getI18nConfig, getI18nMetadata, getTranslations } from '@/lib/api/i18n';
import type { TranslationData } from '@al-ummah/shared-types';

jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

describe('i18n API client in server/Worker runtime (#1919)', () => {
  const originalFetch = global.fetch;

  beforeEach(() => clearTranslationsCache());
  afterEach(() => {
    global.fetch = originalFetch;
    clearTranslationsCache();
  });

  it.each([
    ['config', getI18nConfig],
    ['metadata', getI18nMetadata],
  ] as const)('requests %s with no-store', async (endpoint, read) => {
    const result = { version: '1.0.1' };
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, result }) });
    expect(await read()).toEqual(result);
    expect(global.fetch).toHaveBeenCalledWith(`https://api.test/api/i18n/${endpoint}`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
  });

  it('uses cache: "no-store" when window is undefined', async () => {
    expect(typeof window).toBe('undefined');
    const data: TranslationData = {
      locale: 'en',
      version: '1.0.4',
      updatedAt: '2026-04-01T00:00:00.000Z',
      translations: { common: { save: 'Server Save' } } as unknown as TranslationData['translations'],
      overrides: ['common.save'],
    };
    const fetchMock = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true, result: data }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    expect(await getTranslations('en')).toEqual(data);
    expect(fetchMock).toHaveBeenCalledWith('https://api.test/api/i18n/translations/en', {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
  });
});
