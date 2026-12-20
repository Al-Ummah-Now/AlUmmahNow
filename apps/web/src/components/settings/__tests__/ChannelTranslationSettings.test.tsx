import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CAPTIONS_EN } from '@al-ummah/shared-types';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang === 'ar' ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLang,
    isRTL: mockLang === 'ar',
  }),
}));
let mockFeatures: Record<string, boolean> = {};
const mockRefreshFeatures = jest.fn(async () => undefined);
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: mockFeatures }), refreshFeatures: (...a: unknown[]) => mockRefreshFeatures(...(a as [])) }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ref') }));
const api = {
  getChannelTranslationSettings: jest.fn(),
  setChannelTranslationSettings: jest.fn(),
  getChannelQuranEditions: jest.fn(),
  listQuranEditions: jest.fn(),
  setChannelQuranEdition: jest.fn(),
  resetChannelQuranEdition: jest.fn(),
};
jest.mock('@/lib/api/translate', () => ({
  getChannelTranslationSettings: (...a: unknown[]) => api.getChannelTranslationSettings(...a),
  setChannelTranslationSettings: (...a: unknown[]) => api.setChannelTranslationSettings(...a),
  getChannelQuranEditions: (...a: unknown[]) => api.getChannelQuranEditions(...a),
  listQuranEditions: (...a: unknown[]) => api.listQuranEditions(...a),
  setChannelQuranEdition: (...a: unknown[]) => api.setChannelQuranEdition(...a),
  resetChannelQuranEdition: (...a: unknown[]) => api.resetChannelQuranEdition(...a),
}));

import ChannelTranslationSettings from '../ChannelTranslationSettings';

const cs = CAPTIONS_EN.channelSettings;
const saheeh = { language: 'en', id: 20, name: 'Saheeh International', source: 'default' as const };

describe('ChannelTranslationSettings', () => {
  beforeEach(() => {
    mockLang = 'en';
    mockFeatures = { viewerTranslatedTitles: true, quranEditions: true };
    Object.values(api).forEach((f) => f.mockReset());
    api.getChannelTranslationSettings.mockResolvedValue({ ok: true, data: { viewerTitles: true, platformEnabled: false } });
    api.getChannelQuranEditions.mockResolvedValue({ ok: true, data: { editions: [saheeh, { language: 'ar', id: 0, name: '', source: 'default' }] } });
    api.listQuranEditions.mockResolvedValue({ ok: true, data: { editions: [{ id: 20, name: 'Saheeh International', language: 'en' }, { id: 85, name: 'Abdel Haleem', language: 'en' }] } });
  });

  it('no card at all while neither part is on (no Quran credentials, viewer titles off for the site)', async () => {
    mockFeatures = {};
    const { container } = render(<ChannelTranslationSettings channelId="c1" />);
    await act(async () => {});
    expect(container.querySelector('[data-testid="channel-translation-settings"]')).toBeNull();
    expect(api.getChannelTranslationSettings).not.toHaveBeenCalled();
    expect(api.getChannelQuranEditions).not.toHaveBeenCalled();
  });

  it('only the part that is on: Quran without viewer titles, viewer titles without Quran', async () => {
    mockFeatures = { quranEditions: true };
    const { unmount } = render(<ChannelTranslationSettings channelId="c1" />);
    expect(await screen.findByTestId('channel-quran-en')).toBeInTheDocument();
    expect(screen.queryByTestId('channel-viewer-titles')).toBeNull();
    unmount();
    mockFeatures = { viewerTranslatedTitles: true };
    render(<ChannelTranslationSettings channelId="c1" />);
    expect(await screen.findByTestId('channel-viewer-titles')).toBeInTheDocument();
    expect(screen.queryByTestId('channel-quran-en')).toBeNull();
  });

  it("shows the edition per language (never Arabic), with no 'paused for the site' note", async () => {
    render(<ChannelTranslationSettings channelId="c1" />);
    await waitFor(() => expect(screen.getByTestId('channel-quran-en')).toBeInTheDocument());
    expect(screen.queryByTestId('channel-quran-ar')).toBeNull();
    expect(screen.getByTestId('channel-quran-en')).toHaveTextContent(cs.sourceDefault);
    expect(screen.queryByText(/paused/i)).toBeNull();
    // Hints wrap balanced: no lone "viewers." on a phone
    expect(screen.getByText(cs.hint)).toHaveClass('text-balance');
    expect(screen.getByText(cs.quranHint)).toHaveClass('text-balance');
  });

  it("saves a picked edition and shows it as the channel's choice", async () => {
    api.setChannelQuranEdition.mockResolvedValue({ ok: true, data: { editions: [{ language: 'en', id: 85, name: 'Abdel Haleem', source: 'channel' }] } });
    render(<ChannelTranslationSettings channelId="c1" />);
    const select = await screen.findByTestId('channel-quran-en-select');
    await waitFor(() => expect(select).not.toBeDisabled());
    // Saved as it is picked: the page has one Save, the profile's
    await act(async () => {
      fireEvent.change(select, { target: { value: '85' } });
    });
    expect(api.setChannelQuranEdition).toHaveBeenCalledWith('c1', 'en', 85);
    expect(screen.getByTestId('channel-quran-en')).toHaveAttribute('data-source', 'channel');
    expect(screen.getByTestId('channel-quran-en-reset')).toBeInTheDocument();
  });

  it('says when Quran Foundation is unreachable instead of offering a picker', async () => {
    api.listQuranEditions.mockResolvedValue({ ok: false, status: 503, error: 'quran_unavailable' });
    render(<ChannelTranslationSettings channelId="c1" />);
    await waitFor(() => expect(screen.getByTestId('channel-quran-en')).toHaveTextContent(cs.unavailable));
    expect(screen.queryByTestId('channel-quran-en-select')).toBeNull();
  });

  it('turns machine-translated titles off for the channel', async () => {
    api.setChannelTranslationSettings.mockResolvedValue({ ok: true, data: { viewerTitles: false, platformEnabled: false } });
    render(<ChannelTranslationSettings channelId="c1" />);
    const box = await screen.findByTestId('channel-viewer-titles');
    expect(box).toBeChecked();
    await act(async () => {
      fireEvent.click(box);
    });
    expect(api.setChannelTranslationSettings).toHaveBeenCalledWith('c1', false);
    expect(box).not.toBeChecked();
  });

  it('sets LTR direction on Latin edition names in Arabic RTL UI and renders the full name underneath (#1497)', async () => {
    mockLang = 'ar';
    const longUrdu = { id: 97, name: 'Tafheem e Quran - Syed Abu Ali Maududi', language: 'ur' };
    const arabicScriptUrdu = { id: 234, name: 'تفہیم القرآن', language: 'ur' };
    api.getChannelQuranEditions.mockResolvedValue({
      ok: true,
      data: { editions: [{ language: 'ur', id: 97, name: longUrdu.name, source: 'default' }] },
    });
    api.listQuranEditions.mockResolvedValue({ ok: true, data: { editions: [longUrdu, arabicScriptUrdu] } });

    render(<ChannelTranslationSettings channelId="c1" />);
    const select = await screen.findByTestId('channel-quran-ur-select');
    await waitFor(() => expect(select).not.toBeDisabled());
    // Latin edition name keeps dir="ltr" so ellipsis sits at the end instead of cutting the leading "T"
    expect(select).toHaveAttribute('dir', 'ltr');
    expect(screen.getByTestId('channel-quran-ur-selected-name')).toHaveTextContent(longUrdu.name);

    // Switching to an RTL-script edition switches the select to dir="rtl"
    fireEvent.change(select, { target: { value: '234' } });
    expect(select).toHaveAttribute('dir', 'rtl');
    expect(screen.getByTestId('channel-quran-ur-selected-name')).toHaveTextContent(arabicScriptUrdu.name);
  });
});
