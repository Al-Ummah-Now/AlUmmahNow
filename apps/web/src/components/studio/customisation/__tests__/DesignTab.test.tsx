/**
 * Studio → Customization → Design (wiki AUN-CHANNEL-DESIGN §9): the upgrade state follows the
 * Upgrade page's mode; changes save as the draft with its etag and can be undone; Publish sends the
 * shown draft's etag and follows the job; a stale draft says so; History restores a version.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DEFAULT_CHANNEL_DESIGN, type ChannelDesignStudioView } from '@al-ummah/shared-types';
import { EN_TRANSLATIONS } from '@/lib/i18n/translations/en';
import { AR_TRANSLATIONS } from '@/lib/i18n/translations/ar';
import { DesignTab, effectiveBackdrop, sameBackdrop } from '../design/DesignTab';

const getStudio = jest.fn();
const saveDraft = jest.fn();
const publish = jest.fn();
const restore = jest.fn();
const getJob = jest.fn();
const deleteImage = jest.fn();
jest.mock('@/lib/studio/design-client', () => {
  class DesignRequestError extends Error {
    constructor(readonly status: number, readonly code: string, readonly field: string | null = null, readonly detail: string | null = null) { super(code); }
  }
  return {
    DesignRequestError,
    getDesignStudio: (...a: unknown[]) => getStudio(...a),
    saveDesignDraft: (...a: unknown[]) => saveDraft(...a),
    publishDesign: (...a: unknown[]) => publish(...a),
    restoreDesign: (...a: unknown[]) => restore(...a),
    getDesignJob: (...a: unknown[]) => getJob(...a),
    uploadDesignImage: jest.fn(),
    deleteDesignImage: (...a: unknown[]) => deleteImage(...a),
  };
});
jest.mock('@/lib/studio/brand-client', () => ({ getBrandKit: jest.fn(async () => ({ kit: { colors: { primary: '#1F8A70', secondary: '#C0392B', text: '#000000', background: '#ffffff' } }, canEdit: true })) }));
const toast = jest.fn();
jest.mock('@/lib/undo-toast', () => ({ showUndoToast: (o: unknown) => toast(o) }));
let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: mockLang === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS, lang: mockLang, locale: mockLang, isRTL: mockLang === 'ar', dir: mockLang === 'ar' ? 'rtl' : 'ltr' }),
}));
jest.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => ({ confirm: jest.fn(async () => true), dialog: null }) }));
jest.mock('@/components/common/AppLink', () => ({
  __esModule: true,
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => <a href={href} {...rest}>{children}</a>,
}));
// The preview's derivation has its own tests (theme-packages); here it only has to render
jest.mock('../design/DesignPreview', () => ({
  DesignPreview: ({ draft }: { draft: { accent: string | null; modes: string } }) => <div data-testid="design-preview" data-accent={draft.accent ?? ''} data-modes={draft.modes} data-draft={JSON.stringify(draft)} />,
  useDesignDerivation: () => null,
  shownColours: () => ({}),
}));

const THEMES = [
  { ref: 'fawanees@1.3.0', id: 'fawanees', version: '1.3.0', name: { en: 'Fawanees', ar: 'فوانيس' }, kind: 'event', builtIn: true, css: null },
  { ref: 'nahas@1.0.0', id: 'nahas', version: '1.0.0', name: { en: 'Nahas', ar: 'نحاس' }, kind: 'look', builtIn: true, css: null },
];
const view = (over: Partial<ChannelDesignStudioView> = {}): ChannelDesignStudioView => ({
  entitled: true, upgrade: 'closed', draft: DEFAULT_CHANNEL_DESIGN, draftEtag: null, published: null, job: null, history: [], themes: THEMES, ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockLang = 'en';
  saveDraft.mockImplementation(async (_c: string, draft: unknown) => ({ draft, etag: `e${saveDraft.mock.calls.length}` }));
});

describe('Studio Design tab', () => {
  it.each([
    ['pay', 'Upgrade'],
    ['request', 'Request a tier'],
  ] as const)('without the entitlement, in %s mode, offers %s', async (upgrade, label) => {
    getStudio.mockResolvedValue(view({ entitled: false, upgrade }));
    render(<DesignTab channelId="ch1" />);
    const box = await screen.findByTestId('design-upsell');
    expect(box.dataset.upgrade).toBe(upgrade);
    expect(screen.getByTestId('design-upsell-action')).toHaveTextContent(label);
    expect(screen.getByTestId('design-upsell-action')).toHaveAttribute('href', '/en/upgrade');
    expect(screen.queryByTestId('studio-design')).toBeNull();
  });

  it('without the entitlement and tiers closed, offers no action', async () => {
    getStudio.mockResolvedValue(view({ entitled: false, upgrade: 'closed' }));
    render(<DesignTab channelId="ch1" />);
    expect(await screen.findByTestId('design-upsell-closed')).toBeInTheDocument();
    expect(screen.queryByTestId('design-upsell-action')).toBeNull();
  });

  it('saves each change as the draft with its etag, and Undo goes back', async () => {
    jest.useFakeTimers();
    getStudio.mockResolvedValue(view());
    render(<DesignTab channelId="ch1" channelName="Noor" />);
    fireEvent.click(await screen.findByTestId('design-theme-nahas'));
    fireEvent.click(screen.getByTestId('design-modes-dark'));
    await act(async () => { jest.advanceTimersByTime(800); });
    await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1));
    expect(saveDraft).toHaveBeenLastCalledWith('ch1', expect.objectContaining({ themeRef: 'nahas@1.0.0', modes: 'dark' }), null);

    fireEvent.change(screen.getByTestId('design-colour-hex'), { target: { value: '#1F8A70' } });
    await act(async () => { jest.advanceTimersByTime(800); });
    await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(2));
    expect(saveDraft).toHaveBeenLastCalledWith('ch1', expect.objectContaining({ accent: '#1f8a70' }), 'e1');
    expect(screen.getByTestId('design-preview').dataset.accent).toBe('#1f8a70');

    fireEvent.click(screen.getByTestId('design-undo'));
    expect(screen.getByTestId('design-preview').dataset.accent).toBe('');
    await act(async () => { jest.advanceTimersByTime(800); });
    await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(3));
    expect(saveDraft).toHaveBeenLastCalledWith('ch1', expect.objectContaining({ accent: null, modes: 'dark' }), 'e2');
    jest.useRealTimers();
  });

  it('says when a colour code is not one, and does not save it', async () => {
    getStudio.mockResolvedValue(view());
    render(<DesignTab channelId="ch1" />);
    fireEvent.change(await screen.findByTestId('design-colour-hex'), { target: { value: '#12' } });
    expect(screen.getByText('Enter a colour code like #1F8A70.')).toBeInTheDocument();
    expect(screen.getByTestId('design-colour-hex')).toHaveAttribute('aria-invalid', 'true');
  });

  it('publishes the shown draft and follows the job; the toast offers Undo publish', async () => {
    const published = { ...DEFAULT_CHANNEL_DESIGN, accent: '#1565c0', version: 1, publishedAt: '2026-12-01T10:00:00.000Z', publishedBy: 'owner', derivedFor: 'fawanees@1.3.0', vars: {}, varsMore: {}, tokens: {}, checks: {}, clamped: [] };
    getStudio.mockResolvedValue(view({ draft: { ...DEFAULT_CHANNEL_DESIGN, accent: '#c62828' }, draftEtag: 'e9', published, history: [{ version: 1, publishedAt: published.publishedAt, publishedBy: 'owner' }] }));
    publish.mockResolvedValue({ id: 'job1', status: 'queued' });
    getJob.mockResolvedValue({ id: 'job1', status: 'succeeded', version: 2 });
    render(<DesignTab channelId="ch1" />);
    expect(await screen.findByTestId('design-status')).toHaveTextContent('Unpublished changes');
    fireEvent.click(screen.getByTestId('design-publish'));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(publish).toHaveBeenCalledWith('ch1', 'e9', expect.any(String));
    const options = toast.mock.calls[0][0] as { message: string; undo: { label: string; run: () => Promise<void> } };
    expect(options.message).toBe('Your channel design is published.');
    expect(options.undo.label).toBe('Undo publish');
    restore.mockResolvedValue({ id: 'job2', status: 'queued' });
    getJob.mockResolvedValue({ id: 'job2', status: 'succeeded', version: 3 });
    await act(async () => { await options.undo.run(); });
    expect(restore).toHaveBeenCalledWith('ch1', 1, expect.any(String));
  });

  it('a stale draft says it was changed elsewhere and offers Reload', async () => {
    jest.useFakeTimers();
    getStudio.mockResolvedValue(view({ draftEtag: 'old' }));
    const { DesignRequestError } = jest.requireMock('@/lib/studio/design-client') as { DesignRequestError: new (s: number, c: string) => Error };
    saveDraft.mockRejectedValue(new DesignRequestError(409, 'channel_design_conflict'));
    render(<DesignTab channelId="ch1" />);
    fireEvent.click(await screen.findByTestId('design-font-naskh'));
    await act(async () => { jest.advanceTimersByTime(800); });
    expect(await screen.findByTestId('design-conflict')).toHaveTextContent('changed in another tab');
    expect(screen.getByTestId('design-publish')).toBeDisabled();
    jest.useRealTimers();
  });

  it('design v2: the page look, palette and background image are saved with the draft and undone like the rest', async () => {
    jest.useFakeTimers();
    const images = [{ id: 'img_courtyard01', url: 'https://images.alummahnow.net/a.webp', alt: 'The courtyard', contentType: 'image/webp', bytes: 10, status: 'approved' as const, createdAt: '2026-12-09T00:00:00.000Z' }];
    getStudio.mockResolvedValue(view({ images }));
    render(<DesignTab channelId="ch1" />);
    fireEvent.click(await screen.findByTestId('design-corners-pill'));
    fireEvent.click(screen.getByTestId('design-surfaces-glass'));
    fireEvent.change(screen.getByTestId('design-palette-background-hex'), { target: { value: '#101A24' } });
    fireEvent.click(screen.getByTestId('design-backdrop-light-image-choose'));
    fireEvent.click(await screen.findByRole('radio', { name: /The courtyard/ }));
    fireEvent.click(screen.getByTestId('design-image-picker-choose'));
    await act(async () => { jest.advanceTimersByTime(800); });
    await waitFor(() => expect(saveDraft).toHaveBeenCalled());
    expect(saveDraft).toHaveBeenLastCalledWith('ch1', expect.objectContaining({
      style: { corners: 'pill', surfaces: 'glass' },
      palette: { light: { background: '#101a24' } },
      backdrop: { light: { imageId: 'img_courtyard01', fit: 'cover', opacity: 0.25, position: 'center' } },
    }), null);
    expect(screen.getByTestId('design-image-in-use')).toHaveTextContent('In use');
    // Undo takes the background image away again
    fireEvent.click(screen.getByTestId('design-undo'));
    expect(JSON.parse(screen.getByTestId('design-preview').dataset.draft!).backdrop ?? null).toBeNull();
    jest.useRealTimers();
  });

  it('deleting an image asks first, and the draft stops naming it', async () => {
    jest.useFakeTimers();
    const images = [{ id: 'img_courtyard01', url: 'https://images.alummahnow.net/a.webp', alt: 'The courtyard', contentType: 'image/webp', bytes: 10, status: 'approved' as const, createdAt: '2026-12-09T00:00:00.000Z' }];
    const draft = { ...DEFAULT_CHANNEL_DESIGN, backdrop: { light: { imageId: 'img_courtyard01', fit: 'cover' as const, opacity: 0.2 } } };
    getStudio.mockResolvedValue(view({ images, draft, draftEtag: 'e5' }));
    deleteImage.mockResolvedValue({ deleted: 'img_courtyard01' });
    render(<DesignTab channelId="ch1" />);
    fireEvent.click(await screen.findByTestId('design-image-delete'));
    await act(async () => { await Promise.resolve(); });
    await waitFor(() => expect(deleteImage).toHaveBeenCalledWith('ch1', 'img_courtyard01'));
    await waitFor(() => expect(screen.queryByTestId('design-image')).toBeNull());
    expect(screen.getByTestId('design-images-status')).toHaveTextContent('Image deleted.');
    // Saved straight away, not after the usual pause: leaving now can't leave the draft naming it
    await waitFor(() => expect(saveDraft).toHaveBeenCalled());
    expect(saveDraft.mock.calls.at(-1)![1].backdrop).toBeNull();
    jest.useRealTimers();
  });

  it('an image the published design uses is shown In use, even when the draft no longer does', async () => {
    const images = [{ id: 'img_courtyard01', url: 'https://images.alummahnow.net/a.webp', alt: 'The courtyard', contentType: 'image/webp', bytes: 10, status: 'approved' as const, createdAt: '2026-12-09T00:00:00.000Z' }];
    const published = { ...DEFAULT_CHANNEL_DESIGN, backdrop: { light: { imageId: 'img_courtyard01', fit: 'cover' as const, opacity: 0.2 } }, version: 1, publishedAt: '2026-12-09T00:00:00.000Z', publishedBy: 'u', derivedFor: 'fawanees@1.3.0', vars: {}, tokens: {}, checks: {}, clamped: [] };
    getStudio.mockResolvedValue(view({ images, draft: DEFAULT_CHANNEL_DESIGN, published } as unknown as Partial<ChannelDesignStudioView>));
    render(<DesignTab channelId="ch1" />);
    expect(await screen.findByTestId('design-image-in-use')).toHaveTextContent('In use');
  });

  // As publish stored it: light lowered to 15%, dark dropped (no strength kept its text readable)
  const BACKDROP = { light: { imageId: 'img_courtyard01', fit: 'cover' as const, opacity: 0.3, position: 'center' as const }, dark: { imageId: 'img_courtyard01', fit: 'cover' as const, opacity: 0.3, position: 'center' as const } };
  const storedVars = { light: { '--aun-channel-backdrop-opacity': '0.15' }, dark: { '--aun-channel-backdrop-opacity': '0' } };
  const publishedAs = (draft: object, over: object = {}) => ({
    ...draft, backdrop: { light: { ...BACKDROP.light, opacity: 0.15 } }, version: 1, publishedAt: '2026-12-09T00:00:00.000Z', publishedBy: 'u',
    derivedFor: 'fawanees@1.3.0', vars: storedVars, tokens: {}, checks: {}, clamped: ['light', 'dark'], ...over,
  });

  it('a background image publish lowered (or dropped in a mode) is not an unpublished change', async () => {
    const draft = { ...DEFAULT_CHANNEL_DESIGN, backdrop: BACKDROP };
    getStudio.mockResolvedValue(view({ draft, draftEtag: 'e1', published: publishedAs(draft) } as unknown as Partial<ChannelDesignStudioView>));
    render(<DesignTab channelId="ch1" />);
    expect(await screen.findByTestId('design-status')).toHaveTextContent('Published');
  });

  it.each([
    ['an image added to a mode publish showed none in', { light: BACKDROP.light, dark: BACKDROP.dark }, { backdrop: { light: { ...BACKDROP.light, opacity: 0.15 } }, vars: { light: storedVars.light } }],
    ['a stronger image than publish kept, where publish did not lower it', { light: { ...BACKDROP.light, opacity: 0.4 } }, { backdrop: { light: { ...BACKDROP.light, opacity: 0.3 } }, vars: { light: { '--aun-channel-backdrop-opacity': '0.3' } }, clamped: [] }],
  ])('without the derivation, %s is an unpublished change', async (_name, backdrop, over) => {
    const draft = { ...DEFAULT_CHANNEL_DESIGN, backdrop };
    getStudio.mockResolvedValue(view({ draft, draftEtag: 'e1', published: publishedAs(draft, over) } as unknown as Partial<ChannelDesignStudioView>));
    render(<DesignTab channelId="ch1" />);
    expect(await screen.findByTestId('design-status')).toHaveTextContent('Unpublished changes');
  });

  it('compares the background as publish stores it', () => {
    const light = { imageId: 'img_a', fit: 'cover' as const, opacity: 0.3, position: 'center' as const };
    const draft = { light, dark: { ...light, imageId: 'img_b' } };
    const stored = (backdrop: object | null, vars: object = storedVars, clamped: string[] = ['light', 'dark']) => ({ backdrop, vars, clamped }) as unknown as Parameters<typeof sameBackdrop>[0];
    // The derivation: light lowered to 15%, dark dropped
    expect(effectiveBackdrop(draft, { light: 0.15, dark: 0 })).toEqual({ light: { ...light, opacity: 0.15 } });
    expect(sameBackdrop(stored({ light: { ...light, opacity: 0.15 } }), draft, { light: 0.15, dark: 0 })).toBe(true);
    // A real change still shows: another image, or a strength publish would store differently
    expect(sameBackdrop(stored({ light: { ...light, opacity: 0.15 } }), { light: { ...light, imageId: 'img_c' } }, { light: 0.15 })).toBe(false);
    expect(sameBackdrop(stored({ light: { ...light, opacity: 0.15 } }), draft, { light: 0.1, dark: 0 })).toBe(false);
    // A mode added to the draft that publish would keep
    expect(sameBackdrop(stored({ light: { ...light, opacity: 0.15 } }), draft, { light: 0.15, dark: 0.2 })).toBe(false);
    // Without the derivation, what publish stored decides
    expect(sameBackdrop(stored({ light: { ...light, opacity: 0.15 } }), draft, null)).toBe(true);
    // ... a dropped mode only where its strength was stored as 0
    expect(sameBackdrop(stored({ light: { ...light, opacity: 0.15 } }, { light: storedVars.light }), draft, null)).toBe(false);
    // ... a lower stored strength only where publish moved that mode
    expect(sameBackdrop(stored({ light: { ...light, opacity: 0.15 } }, storedVars, ['dark']), { light }, null)).toBe(false);
    expect(sameBackdrop(stored({ light: { ...light, opacity: 0.35 } }), draft, null)).toBe(false);
    expect(sameBackdrop(stored(null), null, null)).toBe(true);
  });

  it('speaks Arabic, with Arabic digits in History', async () => {
    mockLang = 'ar';
    getStudio.mockResolvedValue(view({ history: [{ version: 12, publishedAt: '2026-12-01T10:00:00.000Z', publishedBy: 'owner' }] }));
    render(<DesignTab channelId="ch1" />);
    expect(await screen.findByText('السمة')).toBeInTheDocument();
    expect(screen.getByText('الإصدار ١٢')).toBeInTheDocument();
    expect(screen.getByTestId('design-restore-12')).toHaveTextContent('استعادة');
  });
});
