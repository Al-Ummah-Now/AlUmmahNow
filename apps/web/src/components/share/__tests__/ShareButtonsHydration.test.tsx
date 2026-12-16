/**
 * The video Share button (watch page) and the short-link Share button (channel header, playlist)
 * before and after hydration: server-rendered they have no click handler, so they are disabled until
 * React hydrates (an early tap used to do nothing and was lost); hydrated, they are enabled and work.
 */
import React from 'react';
import { renderToString } from 'react-dom/server';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EN_TRANSLATIONS } from '@/lib/i18n/translations/en';
import ShareDialog from '@/components/video/ShareDialog';
import { ShareLinkButton } from '../ShareLinkButton';

jest.mock('@/lib/logger-client', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: EN_TRANSLATIONS, isRTL: false, lang: 'en', locale: 'en', dir: 'ltr' }),
}));

const disabledInHtml = (html: string, testId: string) =>
  new RegExp(`<button(?=[^>]*\\sdisabled="")(?=[^>]*data-testid="${testId}")[^>]*>`).test(html);

describe('share buttons before and after hydration', () => {
  it('the video Share button is disabled in the server HTML, then opens the dialog', () => {
    const video = <ShareDialog videoId="v1" title="Tafsir" lang="en" getCurrentTime={() => 0} />;
    expect(disabledInHtml(renderToString(video), 'share-button')).toBe(true);
    render(video);
    const share = screen.getByTestId('share-button');
    expect(share).toBeEnabled();
    fireEvent.click(share);
    expect(screen.getByTestId('share-dialog')).toBeInTheDocument();
  });

  it('the short-link Share button is disabled in the server HTML, then copies', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const button = <ShareLinkButton target={{ kind: 'channel', id: 'c1' }} fallbackPath="/en/channels/c1" title="Noor" testId="channel-share" />;
    expect(disabledInHtml(renderToString(button), 'channel-share')).toBe(true);
    render(button);
    const share = screen.getByTestId('channel-share');
    expect(share).toBeEnabled();
    fireEvent.click(share);
    await waitFor(() => expect(screen.getByTestId('channel-share-status')).toHaveTextContent(EN_TRANSLATIONS.library.linkCopied));
    expect(writeText).toHaveBeenCalled();
  });
});
