/**
 * @jest-environment node
 */
const mockNotFound = jest.fn(() => {
  throw new Error('NEXT_HTTP_ERROR_FALLBACK;404');
});
const mockGetFeatures = jest.fn();
const mockFetchPublicDownloads = jest.fn();

jest.mock('next/navigation', () => ({
  notFound: () => mockNotFound(),
}));
jest.mock('@/lib/features/server', () => ({
  getFeatures: (...args: unknown[]) => mockGetFeatures(...args),
}));
jest.mock('@/lib/apps/downloads', () => ({
  fetchPublicDownloads: (...args: unknown[]) => mockFetchPublicDownloads(...args),
}));

import AppsPage from '../page';

describe('videos /[locale]/apps server page', () => {
  beforeEach(() => {
    jest.clearAllMocks();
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
});
