/**
 * Subtitle track normalization and the browser thumbnail upload client.
 */

import { normalizeSubtitleTrack } from '../subtitle-utils';
import { uploadVideoThumbnail, validateThumbnailFile } from '../video-thumbnail-client';

jest.mock('@/lib/auth/client-token', () => ({
  getClientAuthHeaders: jest.fn().mockResolvedValue({ Authorization: 'Bearer t', channelId: 'active-channel' }),
}));
jest.mock('@/lib/runtime-config', () => ({
  getApiUrl: () => 'https://api.example.com',
}));
jest.mock('@/lib/logger-client', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

describe('normalizeSubtitleTrack', () => {
  it('maps API status and fields to the web track shape', () => {
    expect(normalizeSubtitleTrack({
      language: 'ar', label: 'العربية', url: 'https://x/ar', isDefault: true,
      uploadedAt: '2026-01-01T00:00:00Z', fileSize: 10, status: 'ready',
    }, 'v1')).toEqual({
      videoId: 'v1', language: 'ar', source: 'creator', note: null, edited: false, label: 'العربية', url: 'https://x/ar', isDefault: true,
      fileSize: 10, uploadDate: '2026-01-01T00:00:00Z', status: 'active',
    });
    expect(normalizeSubtitleTrack({ language: 'en', url: 'u', status: 'error' }, 'v1').status).toBe('failed');
  });

  it('retains the API normalization count for the Studio caption list', () => {
    expect(normalizeSubtitleTrack({ language: 'en', url: 'u', longCuesSplit: 2 }, 'v1').longCuesSplit).toBe(2);
  });

  it('says whose a track is and how a machine one was made', () => {
    const of = (raw: Partial<Parameters<typeof normalizeSubtitleTrack>[0]>) => {
      const { source, note, edited } = normalizeSubtitleTrack({ language: 'en', url: 'u', ...raw }, 'v');
      return [source, note, edited];
    };
    expect(of({})).toEqual(['creator', null, false]);
    expect(of({ origin: 'upload' })).toEqual(['creator', null, false]);
    expect(of({ origin: 'machine', machineTranslation: true })).toEqual(['machine', 'auto_translated', false]);
    expect(of({ origin: 'machine_edited' })).toEqual(['machine', 'auto_generated', true]);
  });
});

describe('video thumbnail client', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('validates type and size', () => {
    expect(validateThumbnailFile(new File(['x'], 'a.gif', { type: 'image/gif' }))).toBe('invalid_type');
    expect(validateThumbnailFile(new File([new Uint8Array(3 * 1024 * 1024)], 'a.jpg', { type: 'image/jpeg' }))).toBe('too_large');
    expect(validateThumbnailFile(new File(['x'], 'a.png', { type: 'image/png' }))).toBeNull();
  });

  it('posts multipart to the API with auth and the video channel', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, result: { thumbnailUrl: 'https://images/x.jpg', thumbnailSizes: { hd: 'h' } } }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await uploadVideoThumbnail('vid', new File(['x'], 'a.jpg', { type: 'image/jpeg' }), 'video-channel');

    expect(result).toEqual({ success: true, thumbnailUrl: 'https://images/x.jpg', thumbnailSizes: { hd: 'h' } });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.example.com/api/videos/vid/thumbnail');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ Authorization: 'Bearer t', channelId: 'video-channel' });
    expect((init.body as FormData).get('thumbnail')).toBeInstanceOf(File);
  });

  it('returns the API error on failure', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      headers: new Headers(),
      json: async () => ({ success: false, error: 'Forbidden' }),
    }) as unknown as typeof fetch;

    const result = await uploadVideoThumbnail('vid', new File(['x'], 'a.jpg', { type: 'image/jpeg' }));
    expect(result).toEqual({ success: false, error: 'Forbidden', status: 403 });
  });

  it('passes the refusal code, status and wait of an upload limit (#1466)', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers({ 'Retry-After': '1380' }),
      json: async () => ({ success: false, code: 'upload_limit', error: "You've reached the upload limit; try again later", retryAfter: 1380 }),
    }) as unknown as typeof fetch;

    const result = await uploadVideoThumbnail('vid', new File(['x'], 'a.jpg', { type: 'image/jpeg' }));
    expect(result).toMatchObject({ success: false, code: 'upload_limit', status: 429, retryAfter: 1380 });
  });
});
