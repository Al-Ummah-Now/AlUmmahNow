/**
 * GIF posts upload their file (AlUmmahNow#2272): the composer sends the GIF to
 * POST /api/community/media/upload/gif before it creates the post, and the post keeps the
 * returned URL. Pasting an outside link is gone: the API only keeps GIFs on our media host.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { COMMUNITY_UPLOAD_LIMITS } from '@al-ummah/shared-types';
import { GifPostForm, uploadPostGif } from '../management/forms/GifPostForm';
import { uploadCommunityGif } from '@/lib/api/community-posts';
import { MB, sizedFile } from './upload-limits-test-helpers';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: 'en',
    locale: 'en',
    isRTL: false,
  }),
}));
jest.mock('@/lib/api/community-posts', () => ({ uploadCommunityGif: jest.fn() }));

const upload = jest.mocked(uploadCommunityGif);
beforeEach(() => upload.mockReset());

describe('uploadPostGif', () => {
  it('sends the file under "gif" for the channel and returns the stored GIF', async () => {
    const gif = { url: 'https://images.alummahnow.net/community/ch_1/a.gif', width: 480, height: 270, duration: 5 };
    upload.mockResolvedValue({ ok: true, gif });
    const file = sizedFile('wave.gif', 2 * MB, 'image/gif');
    await expect(uploadPostGif('ch_1', file)).resolves.toEqual({ ok: true, gif });
    expect(upload).toHaveBeenCalledTimes(1);
    const [channelId, form] = upload.mock.calls[0]!;
    expect(channelId).toBe('ch_1');
    expect((form as FormData).get('gif')).toBe(file);
  });

  it('refuses a non-GIF or an oversized file without uploading', async () => {
    await expect(uploadPostGif('ch_1', sizedFile('a.png', MB, 'image/png'))).resolves.toEqual({ ok: false, tooLarge: null });
    const big = await uploadPostGif('ch_1', sizedFile('big.gif', COMMUNITY_UPLOAD_LIMITS.gifBytes + 1, 'image/gif'));
    expect(big.ok).toBe(false);
    expect(!big.ok && big.tooLarge?.maxBytes).toBe(COMMUNITY_UPLOAD_LIMITS.gifBytes);
    expect(upload).not.toHaveBeenCalled();
  });

  it('passes on the API refusing the size', async () => {
    upload.mockResolvedValue({ ok: false, tooLarge: { fileName: 'x.gif', size: 11 * MB, maxBytes: 10 * MB } });
    const res = await uploadPostGif('ch_1', sizedFile('x.gif', 2 * MB, 'image/gif'));
    expect(res).toEqual({ ok: false, tooLarge: { fileName: 'x.gif', size: 11 * MB, maxBytes: 10 * MB } });
  });
});

describe('GifPostForm', () => {
  it('offers only an upload, no outside link field', () => {
    render(<GifPostForm gif={null} onChange={jest.fn()} locale="en" />);
    expect(screen.getByRole('button', { name: /upload gif/i })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
