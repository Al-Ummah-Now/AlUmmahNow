import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrandStudio } from '../BrandStudio';
import { getBrandKit, listStudioAssets, removeStudioAsset, saveBrandKit, uploadStudioAsset } from '@/lib/studio/brand-client';
import type { BrandKit, StudioAsset } from '@/lib/studio/brand-client';

let mockLocale: 'en' | 'ar' = 'en';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: jest.requireActual(`@/lib/i18n/translations/${mockLocale}`)[mockLocale === 'ar' ? 'AR_TRANSLATIONS' : 'EN_TRANSLATIONS'],
    locale: mockLocale,
    lang: mockLocale,
    isRTL: mockLocale === 'ar',
  }),
}));
jest.mock('@/hooks/useTextDirection', () => ({ useTextDirection: () => mockLocale === 'ar' ? 'rtl' : 'ltr' }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ERR-TEST') }));
jest.mock('@/lib/studio/brand-client', () => ({
  getBrandKit: jest.fn(), listStudioAssets: jest.fn(), saveBrandKit: jest.fn(), uploadStudioAsset: jest.fn(),
  removeStudioAsset: jest.fn(), fetchStudioAsset: jest.fn(async () => new Blob()),
}));

const kit: BrandKit = {
  name: { en: 'Example', ar: 'مثال' },
  colors: { primary: '#ffa037', secondary: '#093041', text: '#f7f1e8', background: '#093041' },
  lowerThird: { style: 'bar', position: 'start' },
  watermark: 'none',
};
const asset: StudioAsset = { id: 'clip', name: 'Opening', kind: 'video', contentType: 'video/mp4', bytes: 1024, createdAt: '2026-12-04T00:00:00Z' };

const library = {
  assets: [asset], bytes: 1024,
  limits: { maxAssets: 50, maxAssetBytes: 95 * 1024 ** 2, maxTotalBytes: 1024 ** 3 },
  canEdit: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockLocale = 'en';
  jest.mocked(getBrandKit).mockResolvedValue({ kit: { ...kit, intro: asset.id }, canEdit: true });
  jest.mocked(listStudioAssets).mockResolvedValue(library);
});

it('saves the edited colors and video references in the active channel', async () => {
  jest.mocked(saveBrandKit).mockImplementation(async (_, edited) => ({ kit: edited }));
  render(<BrandStudio channelId="active" />);
  const primary = await screen.findByLabelText('Primary');
  fireEvent.change(primary, { target: { value: '#887766' } });
  expect(screen.getByLabelText('Intro')).toHaveValue('clip');
  expect(screen.getByText(/^Video • /)).toBeVisible();
  expect(screen.getByLabelText('Logo').querySelector('option[value="clip"]')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Save brand kit' }));
  await waitFor(() => expect(saveBrandKit).toHaveBeenCalledWith('active', expect.objectContaining({
    colors: { ...kit.colors, primary: '#887766' },
    intro: 'clip',
  })));
  expect(await screen.findByText('Brand kit saved.')).toBeVisible();
});

it('shows the owner’s kit and shared files in Arabic with team access', async () => {
  mockLocale = 'ar';
  jest.mocked(getBrandKit).mockResolvedValue({ kit, canEdit: false });
  jest.mocked(listStudioAssets).mockResolvedValue({ ...library, canEdit: false });
  render(<BrandStudio channelId="team" />);
  expect(await screen.findByRole('heading', { name: 'هوية العلامة' })).toBeVisible();
  expect(screen.getByTestId('studio-brand')).toHaveAttribute('dir', 'rtl');
  expect(await screen.findByDisplayValue('مثال')).toBeDisabled();
  expect(screen.getByText('Opening', { selector: 'bdi' })).toBeVisible();
  expect(screen.getByText(/^مرئي، /)).toBeVisible();
  expect(screen.getByText(/من أصل .* ملفًا، /)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'حفظ هوية العلامة' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'إزالة' })).toBeNull();
  expect(screen.queryByLabelText('إضافة ملف')).toBeNull();
});

it('uploads a file and clears deleted kit references without losing unsaved changes', async () => {
  jest.mocked(uploadStudioAsset).mockResolvedValue({ ...asset, id: 'second', name: 'Ending' });
  jest.mocked(removeStudioAsset).mockResolvedValue(undefined);
  render(<BrandStudio channelId="active" />);
  const name = await screen.findByLabelText('Brand name (English)');
  fireEvent.change(name, { target: { value: 'Unsaved' } });
  const file = new File(['fixture'], 'Ending.mp4', { type: 'video/mp4' });
  fireEvent.change(screen.getByLabelText('Add a file'), { target: { files: [file] } });
  expect(await screen.findByText('Ending', { selector: 'bdi' })).toBeVisible();
  expect(uploadStudioAsset).toHaveBeenCalledWith('active', file, 'Ending');
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[1]);
  fireEvent.click(await screen.findByTestId('studio-brand-remove-confirm'));
  await waitFor(() => expect(screen.getByLabelText('Intro')).toHaveValue(''));
  expect(removeStudioAsset).toHaveBeenCalledWith('active', 'clip');
  expect(name).toHaveValue('Unsaved');
  expect(screen.getByRole('button', { name: 'Save brand kit' })).toBeEnabled();
});

it.each([
  ['السلام عليكم', 'right'],
  ['Welcome', 'left'],
])('keeps the lower-third frame and Start side for %s when the Studio language changes', async (firstLine, side) => {
  jest.mocked(getBrandKit).mockResolvedValue({ kit: { ...kit, name: { ar: firstLine, en: 'Welcome' } }, canEdit: true });
  const { rerender } = render(<BrandStudio channelId="active" />);
  const frame = await screen.findByTestId('studio-brand-preview-frame');
  expect(frame).toHaveAttribute('dir', 'ltr');
  expect(screen.getByTestId('studio-title-overlay')).toHaveAttribute('data-side', side);
  mockLocale = 'ar';
  rerender(<BrandStudio channelId="active" />);
  expect(screen.getByTestId('studio-brand')).toHaveAttribute('dir', 'rtl');
  expect(frame).toHaveAttribute('dir', 'ltr');
  expect(await screen.findByTestId('studio-title-overlay')).toHaveAttribute('data-side', side);
});
