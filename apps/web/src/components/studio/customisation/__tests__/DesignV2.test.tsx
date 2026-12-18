/**
 * Studio › Design, design v2 (wiki AUN-CHANNEL-DESIGN): the channel's image library (upload with alt
 * text, limits, review states, delete after a confirm), the picker (no raw ids or URLs), the colour
 * palette with its live readability, the background image, and image blocks in the Home layout.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  CHANNEL_DESIGN_MAX_IMAGES, DESIGN_STUDIO_AR, DESIGN_STUDIO_EN, emptyPageBlock,
  type ChannelDesignBackdrop, type ChannelDesignPalette, type ChannelLayoutEntry, type PageBlock,
} from '@al-ummah/shared-types';
import type { DesignImage } from '@/lib/studio/design-client';
import { ImageLibrary } from '../design/ImageLibrary';
import { DesignImagesProvider, ImageField } from '../design/ImagePicker';
import { PaletteEditor } from '../design/PaletteEditor';
import { BackdropEditor } from '../design/BackdropEditor';
import { LayoutEditor } from '../design/LayoutEditor';
import { EN_TRANSLATIONS } from '@/lib/i18n/translations/en';
import { AR_TRANSLATIONS } from '@/lib/i18n/translations/ar';

const upload = jest.fn();
const remove = jest.fn();
jest.mock('@/lib/studio/design-client', () => {
  class DesignRequestError extends Error {
    constructor(readonly status: number, readonly code: string, readonly field: string | null = null, readonly detail: string | null = null) { super(code); }
  }
  return { DesignRequestError, uploadDesignImage: (...a: unknown[]) => upload(...a), deleteDesignImage: (...a: unknown[]) => remove(...a) };
});
let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: mockLang === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS, lang: mockLang, locale: mockLang, isRTL: mockLang === 'ar', dir: mockLang === 'ar' ? 'rtl' : 'ltr' }),
}));

const text = DESIGN_STUDIO_EN;
const image = (id: string, over: Partial<DesignImage> = {}): DesignImage => ({
  id, url: `https://images.alummahnow.net/${id}.webp`, alt: `Alt of ${id}`, contentType: 'image/webp', bytes: 1000, status: 'approved', createdAt: '2026-12-09T00:00:00.000Z', ...over,
});

function Library({ initial, confirm = jest.fn(async () => true), inUse = new Set<string>(), lang = 'en' as 'en' | 'ar' }: { initial: DesignImage[]; confirm?: jest.Mock; inUse?: Set<string>; lang?: 'en' | 'ar' }) {
  const [images, setImages] = React.useState(initial);
  return (
    <ImageLibrary
      channelId="ch1" images={images} onImagesChange={(u) => setImages(u)} inUse={inUse} confirm={confirm}
      text={lang === 'ar' ? DESIGN_STUDIO_AR : text} locale={lang} fileInputId="file"
    />
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockLang = 'en';
});

describe('ImageLibrary', () => {
  it('shows the count, the review states, and never a rejected image', () => {
    render(<Library initial={[image('img_ok_000001'), image('img_wait_00001', { status: 'pending' }), image('img_no_000001', { status: 'rejected' })]} inUse={new Set(['img_ok_000001'])} />);
    expect(screen.getByTestId('design-images-count')).toHaveTextContent('3 of 24 images');
    const [ok, pending, rejected] = screen.getAllByTestId('design-image');
    expect(within(ok).getByTestId('design-image-in-use')).toBeInTheDocument();
    expect(within(pending).getByTestId('design-image-status-pending')).toHaveTextContent('Pending review');
    expect(within(rejected).getByTestId('design-image-status-rejected')).toHaveTextContent('Not allowed');
    expect(within(rejected).queryByRole('img')).toBeNull();
    expect(rejected.querySelector('img')).toBeNull();
    expect(within(rejected).getByText(text.imagesRejectedHelp)).toBeInTheDocument();
  });

  it('refuses a wrong type or a file over 5 MB before sending it', () => {
    render(<Library initial={[]} />);
    expect(screen.getByTestId('design-images-empty')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('design-images-file'), { target: { files: [new File(['x'], 'a.gif', { type: 'image/gif' })] } });
    expect(screen.getByTestId('design-images-error')).toHaveTextContent(text.imagesWrongType);
    expect(screen.getByTestId('design-images-submit')).toBeDisabled();
    const big = new File(['x'], 'big.png', { type: 'image/png' });
    Object.defineProperty(big, 'size', { value: 5 * 1024 * 1024 + 1 });
    fireEvent.change(screen.getByTestId('design-images-file'), { target: { files: [big] } });
    expect(screen.getByTestId('design-images-error')).toHaveTextContent(text.imagesTooLarge);
    expect(upload).not.toHaveBeenCalled();
  });

  it('uploads with its alt text, adds it, and says so', async () => {
    upload.mockResolvedValue(image('img_new_00001', { status: 'pending', alt: 'The courtyard' }));
    render(<Library initial={[]} />);
    const file = new File(['x'], 'a.webp', { type: 'image/webp' });
    fireEvent.change(screen.getByTestId('design-images-file'), { target: { files: [file] } });
    fireEvent.change(screen.getByTestId('design-images-alt'), { target: { value: '  The courtyard ' } });
    fireEvent.click(screen.getByTestId('design-images-submit'));
    await waitFor(() => expect(upload).toHaveBeenCalledWith('ch1', file, expect.objectContaining({ alt: 'The courtyard' })));
    expect(await screen.findByTestId('design-image')).toHaveAttribute('data-status', 'pending');
    expect(screen.getByTestId('design-images-status')).toHaveTextContent('Image uploaded.');
  });

  it('a full library says so instead of offering an upload; the server limit is explained too', async () => {
    const full = Array.from({ length: CHANNEL_DESIGN_MAX_IMAGES }, (_, i) => image(`img_full_${String(i).padStart(4, '0')}`));
    const { unmount } = render(<Library initial={full} />);
    expect(screen.getByTestId('design-images-limit')).toHaveTextContent('You have 24 images');
    expect(screen.queryByTestId('design-images-upload')).toBeNull();
    unmount();
    const { DesignRequestError } = jest.requireMock('@/lib/studio/design-client') as { DesignRequestError: new (s: number, c: string) => Error };
    upload.mockRejectedValue(new DesignRequestError(400, 'channel_design_image_limit'));
    render(<Library initial={[]} />);
    fireEvent.change(screen.getByTestId('design-images-file'), { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } });
    fireEvent.click(screen.getByTestId('design-images-submit'));
    expect(await screen.findByTestId('design-images-error')).toHaveTextContent('the most a channel can keep');
  });

  it('delete asks first; cancelling keeps the image', async () => {
    const confirm = jest.fn(async () => false);
    render(<Library initial={[image('img_ok_000001')]} confirm={confirm} />);
    fireEvent.click(screen.getByTestId('design-image-delete'));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: text.imagesDeleteTitle, confirmLabel: text.imagesDelete, danger: true })));
    expect(remove).not.toHaveBeenCalled();
    expect(screen.getByTestId('design-image')).toBeInTheDocument();
    // The button names its image
    expect(screen.getByTestId('design-image-delete')).toHaveAccessibleName('Delete Alt of img_ok_000001');
  });

  it('after a delete, focus moves to the next image’s Delete, or to the upload field when none is left', async () => {
    remove.mockResolvedValue({});
    render(<Library initial={[image('img_a_0000001'), image('img_b_0000001')]} />);
    fireEvent.click(screen.getAllByTestId('design-image-delete')[0]);
    await waitFor(() => expect(screen.getAllByTestId('design-image')).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('design-image-delete')).toHaveFocus());
    expect(screen.getByTestId('design-image-delete')).toHaveAccessibleName('Delete Alt of img_b_0000001');
    fireEvent.click(screen.getByTestId('design-image-delete'));
    await waitFor(() => expect(screen.queryByTestId('design-image')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('design-images-file')).toHaveFocus());
  });

  it('refuses an empty file, and a size error from the server says size, not type', async () => {
    render(<Library initial={[]} />);
    fireEvent.change(screen.getByTestId('design-images-file'), { target: { files: [new File([], 'empty.png', { type: 'image/png' })] } });
    expect(screen.getByTestId('design-images-error')).toHaveTextContent(text.imagesEmptyFile);
    expect(screen.getByTestId('design-images-submit')).toBeDisabled();
    const { DesignRequestError } = jest.requireMock('@/lib/studio/design-client') as { DesignRequestError: new (s: number, c: string, f: string | null, d: string | null) => Error };
    for (const [detail, message] of [['size', text.imagesTooLarge], ['type', text.imagesWrongType]] as const) {
      upload.mockRejectedValueOnce(new DesignRequestError(400, 'invalid_channel_design_image', null, detail));
      fireEvent.change(screen.getByTestId('design-images-file'), { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } });
      fireEvent.click(screen.getByTestId('design-images-submit'));
      expect(await screen.findByTestId('design-images-error')).toHaveTextContent(message);
    }
  });

  it('a failed delete keeps the image and says so', async () => {
    remove.mockRejectedValue(new Error('down'));
    render(<Library initial={[image('img_ok_000001')]} />);
    fireEvent.click(screen.getByTestId('design-image-delete'));
    expect(await screen.findByTestId('design-images-error')).toHaveTextContent(text.imagesDeleteFailed);
    expect(screen.getByTestId('design-image')).toBeInTheDocument();
  });

  it('speaks Arabic with Arabic digits', () => {
    render(<Library initial={[image('img_ok_000001', { alt: '' })]} lang="ar" />);
    expect(screen.getByTestId('design-images-count')).toHaveTextContent('١ من ٢٤ صورة');
    expect(screen.getByTestId('design-image')).toHaveTextContent('الصورة ١');
    expect(document.body.textContent).not.toMatch(/[0-9]|فيديو/);
  });
});

function Backdrop({ initial = null, images, modes = ['light', 'dark'] as ('light' | 'dark')[], shown }: { initial?: ChannelDesignBackdrop | null; images: DesignImage[]; modes?: ('light' | 'dark')[]; shown?: Partial<Record<'light' | 'dark', number>> }) {
  const [backdrop, setBackdrop] = React.useState<ChannelDesignBackdrop | null>(initial);
  return (
    <DesignImagesProvider value={{ images, text, locale: 'en' }}>
      <BackdropEditor backdrop={backdrop} modes={modes} onChange={setBackdrop} images={images} derived={shown ? ({ design: { backdropOpacity: shown } } as unknown as React.ComponentProps<typeof BackdropEditor>['derived']) : null} text={text} locale="en" onUpload={jest.fn()} />
      <output data-testid="value">{JSON.stringify(backdrop)}</output>
    </DesignImagesProvider>
  );
}
const value = () => JSON.parse(screen.getByTestId('value').textContent!);

describe('BackdropEditor and the picker', () => {
  it('chooses from the library (rejected images are not offered), then fit, strength and position', async () => {
    render(<Backdrop images={[image('img_ok_000001'), image('img_wait_00001', { status: 'pending' }), image('img_no_000001', { status: 'rejected' })]} />);
    fireEvent.click(screen.getByTestId('design-backdrop-light-image-choose'));
    const dialog = await screen.findByTestId('design-image-picker');
    expect(within(dialog).getAllByRole('radio')).toHaveLength(2);
    expect(within(dialog).getByTestId('design-image-picker-choose')).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('radio', { name: /Alt of img_wait_00001/ }));
    fireEvent.click(within(dialog).getByTestId('design-image-picker-choose'));
    expect(value()).toEqual({ light: { imageId: 'img_wait_00001', fit: 'cover', opacity: 0.25, position: 'center' } });
    // Pending: visitors see it once approved
    expect(screen.getByTestId('design-backdrop-light-pending')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('design-backdrop-light-fit'), { target: { value: 'tile' } });
    fireEvent.change(screen.getByTestId('design-backdrop-light-opacity'), { target: { value: '40' } });
    fireEvent.change(screen.getByTestId('design-backdrop-light-position'), { target: { value: 'top' } });
    expect(value().light).toEqual({ imageId: 'img_wait_00001', fit: 'tile', opacity: 0.4, position: 'top' });
    expect(screen.getByTestId('design-backdrop-light-opacity-value')).toHaveTextContent('40%');
    expect(screen.getByTestId('design-backdrop-light-opacity')).toHaveAttribute('aria-valuetext', '40%');
  });

  it('says when the image is lowered, and when a mode can’t show it at all (not “lowered to 0%”)', () => {
    const initial = { light: { imageId: 'img_ok_000001', fit: 'cover' as const, opacity: 0.3 }, dark: { imageId: 'img_b_0000001', fit: 'cover' as const, opacity: 0.3 } };
    render(<Backdrop images={[image('img_ok_000001'), image('img_b_0000001')]} initial={initial} shown={{ light: 0.15, dark: 0 }} />);
    expect(screen.getByTestId('design-backdrop-light-lowered')).toHaveTextContent('lowered to 15%');
    expect(screen.queryByTestId('design-backdrop-light-hidden')).toBeNull();
    expect(screen.getByTestId('design-backdrop-dark-hidden')).toHaveTextContent(text.backdropHidden);
    expect(screen.queryByTestId('design-backdrop-dark-lowered')).toBeNull();
  });

  it('Enter on an image in the picker chooses it', async () => {
    render(<Backdrop images={[image('img_ok_000001'), image('img_b_0000001')]} />);
    fireEvent.click(screen.getByTestId('design-backdrop-light-image-choose'));
    const dialog = await screen.findByTestId('design-image-picker');
    fireEvent.keyDown(within(dialog).getByRole('radio', { name: /Alt of img_b_0000001/ }), { key: 'Enter' });
    expect(value()).toEqual({ light: { imageId: 'img_b_0000001', fit: 'cover', opacity: 0.25, position: 'center' } });
  });

  it('an image no longer in the library says so and can be cleared, even where an image is required', async () => {
    const onChange = jest.fn();
    render(
      <DesignImagesProvider value={{ images: [], text, locale: 'en' }}>
        <ImageField label="Image" value="img_gone_00001" onChange={onChange} clearable={false} testId="f" />
      </DesignImagesProvider>,
    );
    expect(screen.getByTestId('f-name')).toHaveTextContent(text.imagesMissing);
    fireEvent.click(screen.getByTestId('f-clear'));
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it('draws only images on our own hosts', () => {
    render(<Backdrop images={[image('img_ok_000001', { url: 'https://evil.example/a.webp' })]} initial={{ light: { imageId: 'img_ok_000001', fit: 'cover', opacity: 0.3 } }} />);
    expect(screen.getByTestId('design-backdrop-light').querySelector('img')).toBeNull();
  });

  it('one image for both modes, and Remove', () => {
    render(<Backdrop images={[image('img_ok_000001')]} initial={{ light: { imageId: 'img_ok_000001', fit: 'cover', opacity: 0.3 } }} />);
    fireEvent.click(screen.getByTestId('design-backdrop-same'));
    expect(value().dark).toEqual(value().light);
    expect(screen.queryByTestId('design-backdrop-dark')).toBeNull();
    fireEvent.change(screen.getByTestId('design-backdrop-light-opacity'), { target: { value: '20' } });
    expect(value().dark.opacity).toBe(0.2);
    fireEvent.click(screen.getByTestId('design-backdrop-light-image-clear'));
    expect(value()).toBeNull();
  });
});

function Palette({ initial = null, brand = null, modes = ['light', 'dark'] as ('light' | 'dark')[] }: { initial?: ChannelDesignPalette | null; brand?: { primary: string; secondary: string } | null; modes?: ('light' | 'dark')[] }) {
  const [palette, setPalette] = React.useState<ChannelDesignPalette | null>(initial);
  return (
    <>
      <PaletteEditor palette={palette} modes={modes} onChange={setPalette} brand={brand} derived={null} text={text} locale="en" />
      <output data-testid="value">{JSON.stringify(palette)}</output>
    </>
  );
}

describe('PaletteEditor', () => {
  it('sets a colour per mode, puts the theme’s back, and resets', () => {
    render(<Palette />);
    fireEvent.change(screen.getByTestId('design-palette-background-hex'), { target: { value: '#F4EFE6' } });
    expect(value()).toEqual({ light: { background: '#f4efe6' } });
    fireEvent.click(screen.getByTestId('design-palette-mode-dark'));
    fireEvent.change(screen.getByTestId('design-palette-text-picker'), { target: { value: '#e9eef3' } });
    expect(value()).toEqual({ light: { background: '#f4efe6' }, dark: { text: '#e9eef3' } });
    fireEvent.click(screen.getByTestId('design-palette-text-reset'));
    expect(value()).toEqual({ light: { background: '#f4efe6' } });
    fireEvent.click(screen.getByTestId('design-palette-reset-all'));
    expect(value()).toBeNull();
  });

  it('an unfinished code is not saved and says why; each field is named with its mode', () => {
    render(<Palette />);
    const hex = screen.getByTestId('design-palette-surface-hex');
    fireEvent.change(hex, { target: { value: '#12' } });
    expect(hex).toHaveAttribute('aria-invalid', 'true');
    expect(value()).toBeNull();
    expect(hex).toHaveAccessibleName('Surface (cards) hex code (Light)');
  });

  it('applies the brand kit as primary and secondary in every mode', () => {
    render(<Palette brand={{ primary: '#1F8A70', secondary: '#C0392B' }} />);
    fireEvent.click(screen.getByTestId('design-palette-brand'));
    expect(value()).toEqual({ light: { primary: '#1f8a70', secondary: '#c0392b' }, dark: { primary: '#1f8a70', secondary: '#c0392b' } });
  });

  it('with one mode, the brand kit keeps the other mode’s colours', () => {
    render(<Palette brand={{ primary: '#1F8A70', secondary: '#C0392B' }} modes={['light']} initial={{ dark: { text: '#e9eef3' } }} />);
    fireEvent.click(screen.getByTestId('design-palette-brand'));
    expect(value()).toEqual({ light: { primary: '#1f8a70', secondary: '#c0392b' }, dark: { text: '#e9eef3' } });
  });

  it('every row has the swatch, the code field and one “The theme’s” button; pressed while it uses the theme’s colour', () => {
    render(<Palette initial={{ light: { primary: '#0b4a38' } }} />);
    for (const key of ['background', 'surface', 'primary', 'secondary', 'text']) {
      expect(screen.getByTestId(`design-palette-${key}-picker`)).toBeInTheDocument();
      expect(screen.getByTestId(`design-palette-${key}-hex`)).toBeInTheDocument();
      const button = screen.getByTestId(`design-palette-${key}-reset`);
      expect(button).toHaveTextContent('The theme’s');
      expect(button).toHaveAttribute('aria-pressed', key === 'primary' ? 'false' : 'true');
    }
    fireEvent.change(screen.getByTestId('design-palette-secondary-hex'), { target: { value: '#7a4b2a' } });
    expect(screen.getByTestId('design-palette-secondary-reset')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByTestId('design-palette-primary-reset'));
    expect(screen.getByTestId('design-palette-primary-reset')).toHaveAttribute('aria-pressed', 'true');
    expect(value()).toEqual({ light: { secondary: '#7a4b2a' } });
  });

  it('the picker and the code field have different names', () => {
    render(<Palette />);
    expect(screen.getByTestId('design-palette-surface-picker')).toHaveAccessibleName('Surface (cards) (Light)');
    expect(screen.getByTestId('design-palette-surface-hex')).toHaveAccessibleName('Surface (cards) hex code (Light)');
  });
});

describe('PaletteEditor readout (live derivation)', () => {
  // jsdom has no structuredClone (the theme packages copy with it)
  globalThis.structuredClone ??= (<T,>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)))) as typeof structuredClone;

  it('shows the readability visitors get, each at least AA, and names a colour that was moved', async () => {
    const lib = await import('@al-ummah/theme-packages');
    const pkg = lib.BUILT_IN_PACKAGES.lantern;
    // A text colour too close to the page: the derivation moves it
    const palette = { light: { background: '#f4efe6', text: '#c9c2b8' } };
    const derived = { lib, colors: lib.resolvedColors(pkg), design: lib.deriveChannelDesign(pkg, { modes: 'light', accent: null, palette, style: { surfaces: 'glass' } }) };
    render(<PaletteEditor palette={palette} modes={['light']} onChange={jest.fn()} brand={null} derived={derived} text={text} locale="en" />);
    const readout = screen.getByTestId('design-readout-light');
    for (const row of ['text-page', 'text-cards', 'links', 'buttons']) {
      expect(within(readout).getByTestId(`design-readout-${row}`)).toHaveAttribute('data-pass', 'true');
    }
    expect(screen.getByTestId('design-palette-text-adjusted')).toHaveTextContent('Adjusted for readability: Text');
    expect(screen.queryByTestId('design-palette-background-adjusted')).toBeNull();
  });
});

describe('LayoutEditor image blocks', () => {
  const images = [image('img_ok_000001', { alt: 'The courtyard' }), image('img_no_000001', { status: 'rejected' })];
  function Layout({ initial }: { initial: ChannelLayoutEntry[] | null }) {
    const [layout, setLayout] = React.useState(initial);
    return (
      <DesignImagesProvider value={{ images, text, locale: 'en' }}>
        <LayoutEditor layout={layout} sections={[]} onChange={setLayout} text={text} locale="en" />
        <output data-testid="value">{JSON.stringify(layout)}</output>
      </DesignImagesProvider>
    );
  }

  it('offers image, gallery and text-and-image blocks', () => {
    render(<Layout initial={null} />);
    const options = [...screen.getByTestId('design-layout-add-type').querySelectorAll('option')].map((o) => o.textContent);
    expect(options).toEqual(expect.arrayContaining(['Image', 'Gallery', 'Text and image']));
  });

  it('an image block takes a library image by id (no URL field), with its alt text', async () => {
    render(<Layout initial={null} />);
    fireEvent.change(screen.getByTestId('design-layout-add-type'), { target: { value: 'image' } });
    fireEvent.click(screen.getByTestId('design-layout-add'));
    expect(screen.getByTestId('design-field-image-name')).toHaveTextContent('No image chosen');
    expect(screen.queryByLabelText(/url/i)).toBeNull();
    fireEvent.click(screen.getByTestId('design-field-image-choose'));
    fireEvent.click(await screen.findByRole('radio', { name: /The courtyard/ }));
    fireEvent.click(screen.getByTestId('design-image-picker-choose'));
    fireEvent.change(screen.getByTestId('design-field-alt'), { target: { value: 'Lanterns in the courtyard' } });
    const block = value()[0].block as { type: string; media_id: unknown; alt: string };
    expect(block).toMatchObject({ type: 'image', media_id: 'img_ok_000001', alt: 'Lanterns in the courtyard' });
    expect(screen.getByTestId('design-field-image-name')).toHaveTextContent('The courtyard');
  });

  it('a gallery adds images one by one; a hero can use an image background', async () => {
    const hero = { kind: 'block', block: { ...emptyPageBlock('hero', 'hero-1'), title: 'Welcome', background: 'image' } as PageBlock } as ChannelLayoutEntry;
    render(<Layout initial={[hero, { kind: 'block', block: emptyPageBlock('gallery', 'g-1') }]} />);
    const [heroEntry, galleryEntry] = screen.getAllByTestId('design-layout-entry');
    fireEvent.click(within(heroEntry).getByTestId('design-layout-edit'));
    // Named as an image, never as a gradient (N11)
    expect(within(heroEntry).getByDisplayValue('Image')).toBeInTheDocument();
    fireEvent.click(within(heroEntry).getByTestId('design-field-hero-image-choose'));
    fireEvent.click(await screen.findByRole('radio', { name: /The courtyard/ }));
    fireEvent.click(screen.getByTestId('design-image-picker-choose'));
    expect(value()[0].block.media_id).toBe('img_ok_000001');

    fireEvent.click(within(galleryEntry).getByTestId('design-layout-edit'));
    fireEvent.click(within(galleryEntry).getByText(text.imagesAddItem));
    fireEvent.click(within(galleryEntry).getByTestId('design-field-gallery-0-choose'));
    await act(async () => { fireEvent.click(await screen.findByRole('radio', { name: /The courtyard/ })); });
    fireEvent.click(screen.getByTestId('design-image-picker-choose'));
    expect(value()[1].block.items).toEqual([{ media_id: 'img_ok_000001', alt: '', caption: '' }]);
  });
});
