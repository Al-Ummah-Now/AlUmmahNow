/**
 * @jest-environment node
 */
const mockNotFound = jest.fn(() => {
  throw new Error('NEXT_HTTP_ERROR_FALLBACK;404');
});
const mockGetFeatures = jest.fn();
const mockFetchPublicDownloads = jest.fn();
const mockHeaders = jest.fn();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
}));
jest.mock('next/navigation', () => ({
  notFound: () => mockNotFound(),
}));
jest.mock('@/lib/features/server', () => ({
  getFeatures: (...args: unknown[]) => mockGetFeatures(...args),
}));
jest.mock('@/lib/apps/downloads', () => ({
  fetchPublicDownloads: (...args: unknown[]) => mockFetchPublicDownloads(...args),
}));

import { renderToStaticMarkup } from 'react-dom/server';
import AppsPage, { generateMetadata } from '../page';

describe('videos /[locale]/apps server page', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHeaders.mockResolvedValue(
      new Headers({ 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }),
    );
  });

  it('calls notFound() when appDownloads feature is off', async () => {
    mockGetFeatures.mockResolvedValue({ appDownloads: false });
    await expect(AppsPage({ params: Promise.resolve({ locale: 'en' }) })).rejects.toThrow('404');
    expect(mockNotFound).toHaveBeenCalledTimes(1);
    expect(mockFetchPublicDownloads).not.toHaveBeenCalled();
  });

  it('calls notFound() when appDownloads is on but catalogue is null or empty (never leaves hollow page)', async () => {
    mockGetFeatures.mockResolvedValue({ appDownloads: true });
    mockFetchPublicDownloads.mockResolvedValueOnce(null);
    await expect(AppsPage({ params: Promise.resolve({ locale: 'en' }) })).rejects.toThrow('404');

    mockFetchPublicDownloads.mockResolvedValueOnce({ updatedAt: null, files: [] });
    await expect(AppsPage({ params: Promise.resolve({ locale: 'ar' }) })).rejects.toThrow('404');
    expect(mockNotFound).toHaveBeenCalledTimes(2);
  });

  describe('on production, where the viewer is on Google Play', () => {
    const before = process.env.NEXTJS_ENV;
    beforeEach(() => { process.env.NEXTJS_ENV = 'production'; });
    afterEach(() => { process.env.NEXTJS_ENV = before; });

    it('shows the page with the downloads switch off, without asking for files', async () => {
      mockGetFeatures.mockResolvedValue({ appDownloads: false });
      const html = renderToStaticMarkup(await AppsPage({ params: Promise.resolve({ locale: 'ar' }) }));
      expect(html).toContain('id=net.alummahnow.app&amp;hl=ar');
      expect(html).toContain('"@type":"MobileApplication"');
      expect(mockFetchPublicDownloads).not.toHaveBeenCalled();
      expect((await generateMetadata({ params: Promise.resolve({ locale: 'ar' }) })).title).toBe('التطبيقات');
    });

    it.each(['qa', 'stage'])('%s claims no store', async (env) => {
      process.env.NEXTJS_ENV = env;
      mockGetFeatures.mockResolvedValue({ appDownloads: false });
      await expect(AppsPage({ params: Promise.resolve({ locale: 'en' }) })).rejects.toThrow('404');
    });
  });

  it('detects the visitor OS from User-Agent headers and forwards initialOs', async () => {
    mockGetFeatures.mockResolvedValue({ appDownloads: true });
    mockFetchPublicDownloads.mockResolvedValue({
      updatedAt: '2026-12-02T12:00:00Z',
      files: [
        {
          app: 'viewer',
          platform: 'macos',
          arch: 'universal',
          version: '0.1.0-preview.1',
          date: '2026-12-01T10:00:00Z',
          size: 40_000_000,
          kind: 'dmg',
          sha256: 'c'.repeat(64),
          url: 'https://example.com/viewer.dmg',
          channel: 'stable',
          prerelease: true,
          osSigned: false,
        },
      ],
    });
    mockHeaders.mockResolvedValue(
      new Headers({ 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }),
    );

    const html = renderToStaticMarkup(await AppsPage({ params: Promise.resolve({ locale: 'en' }) }));
    expect(html).toContain('Download for Mac');
  });
});
