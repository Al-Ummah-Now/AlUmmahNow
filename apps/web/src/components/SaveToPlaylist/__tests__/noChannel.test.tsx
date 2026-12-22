/**
 * Playlists without a channel (owner request 2026-11-13): a signed-in user
 * with no active channel saves to their personal playlists. The dialog used
 * to say "a channel is required" and offer nothing.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import SaveToPlaylist from '../index';
import { registerTranslator } from '@/lib/i18n/translate-text';
import { addVideoToPlaylist, createPlaylist, listPlaylists, removeVideoFromPlaylist } from '@/lib/api/playlists';

let mockChannel: { id: string } | null = null;
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, isRTL: false, lang: 'en' }),
}));
jest.mock('@/components/AuthProvider/authContext', () => ({ useAuth: () => ({ user: { id: 'usr_1' } }) }));
jest.mock('@/hooks/useMultiAccount', () => ({ useCurrentChannel: () => mockChannel }));
jest.mock('@/lib/api/playlists', () => ({
  listPlaylists: jest.fn(),
  createPlaylist: jest.fn(),
  addVideoToPlaylist: jest.fn(),
  removeVideoFromPlaylist: jest.fn(),
}));

const mockList = listPlaylists as jest.MockedFunction<typeof listPlaylists>;
const mockCreate = createPlaylist as jest.MockedFunction<typeof createPlaylist>;
const mockAdd = addVideoToPlaylist as jest.MockedFunction<typeof addVideoToPlaylist>;
const mockRemove = removeVideoFromPlaylist as jest.MockedFunction<typeof removeVideoFromPlaylist>;

beforeEach(() => {
  jest.clearAllMocks();
  mockChannel = null;
});

describe('SaveToPlaylist without a channel', () => {
  it('lists the personal playlists and toggles the video in them, with no channel header', async () => {
    mockList.mockResolvedValue({ data: [{ id: 'pl_me', name: 'Mine', title: 'Mine', channelId: '', videos: [] }] } as never);
    mockAdd.mockResolvedValue({ success: true } as never);
    mockRemove.mockResolvedValue({ success: true } as never);
    const { container } = render(<SaveToPlaylist videoId="v1" />);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await screen.findByRole('dialog');
    expect(mockList).toHaveBeenCalledWith({ mine: true, limit: 50 });
    expect(screen.queryByText(/channel/i)).toBeNull();

    const box = await waitFor(() => {
      const found = container.querySelector('[data-playlist-id="pl_me"] input[type="checkbox"]') as HTMLInputElement | null;
      expect(found).not.toBeNull();
      return found!;
    });
    await act(async () => { fireEvent.click(box); });
    expect(mockAdd).toHaveBeenCalledWith('pl_me', { videoId: 'v1' }, { channelId: '' });
    await waitFor(() => expect(box.checked).toBe(true));
    await act(async () => { fireEvent.click(box); });
    expect(mockRemove).toHaveBeenCalledWith('pl_me', 'v1', { channelId: '' });
  });

  it('creates a personal playlist with the video in it', async () => {
    mockList.mockResolvedValue({ data: [] } as never);
    mockCreate.mockResolvedValue({ success: true, result: { playlist: { id: 'pl_new', name: 'Fresh', title: 'Fresh', channelId: '' } } } as never);
    mockAdd.mockResolvedValue({ success: true } as never);
    const { container } = render(<SaveToPlaylist videoId="v1" />);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(screen.getByTestId('save-to-playlist-title-en'), { target: { value: 'Fresh' } });
    await act(async () => { fireEvent.submit(dialog.querySelector('form')!); });
    expect(mockCreate).toHaveBeenCalledWith({ name: 'Fresh', titleLocalized: { en: 'Fresh' }, isPublic: true }, { channelId: '' });
    expect(mockAdd).toHaveBeenCalledWith('pl_new', { videoId: 'v1' }, { channelId: '' });
    await waitFor(() => expect(container.querySelector('[data-playlist-id="pl_new"]')).not.toBeNull());
  });

  it('with a channel active it lists and creates the channel\'s playlists, as before', async () => {
    mockChannel = { id: 'ch1' };
    mockList.mockResolvedValue({ data: [] } as never);
    render(<SaveToPlaylist videoId="v1" />);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await screen.findByRole('dialog');
    expect(mockList).toHaveBeenCalledWith({ channelId: 'ch1', limit: 50 });
  });

  it('stays open while the "replace your text?" question of a translation is answered', async () => {
    mockList.mockResolvedValue({ data: [] } as never);
    act(() => registerTranslator(async () => 'جديدة'));
    render(<SaveToPlaylist videoId="v1" />);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    fireEvent.change(await screen.findByTestId('save-to-playlist-title-en'), { target: { value: 'Fresh' } });
    fireEvent.change(screen.getByTestId('save-to-playlist-title-ar'), { target: { value: 'قديمة' } });
    for (const answer of ['escape', 'replace']) {
      fireEvent.click(screen.getByTestId('save-to-playlist-title-pair-translate-ar'));
      const question = await screen.findByRole('alertdialog');
      if (answer === 'escape') fireEvent.keyDown(question, { key: 'Escape' });
      else {
        const yes = within(question).getAllByRole('button').at(-1)!;
        fireEvent.mouseDown(yes);
        fireEvent.click(yes);
      }
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(screen.getByTestId('save-to-playlist-title-ar')).toHaveValue(answer === 'escape' ? 'قديمة' : 'جديدة');
    }
    act(() => registerTranslator(null));
  });

  it('opens from outside (the card menu) without its own button', async () => {
    mockList.mockResolvedValue({ data: [] } as never);
    const onOpenChange = jest.fn();
    render(<SaveToPlaylist videoId="v1" open onOpenChange={onOpenChange} />);
    expect(screen.queryByRole('button', { name: /^save to playlist$/i })).toBeNull();
    await screen.findByRole('dialog');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('brings the whole menu on screen once the list has arrived, and names the new playlist form', async () => {
    let answer: (value: unknown) => void = () => {};
    mockList.mockReturnValue(new Promise((resolve) => { answer = resolve; }) as never);
    const scrolled = jest.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrolled;
    try {
      render(<SaveToPlaylist videoId="v1" />);
      fireEvent.click(screen.getByRole('button', { name: /save/i }));
      const dialog = await screen.findByRole('dialog');
      scrolled.mockClear();
      await act(async () => { answer({ data: [{ id: 'pl_me', name: 'Mine', title: 'Mine', channelId: '', videos: [] }] }); });
      await waitFor(() => expect(scrolled).toHaveBeenCalledWith({ block: 'nearest' }));
      expect(scrolled.mock.contexts[0]).toBe(dialog);
      expect(within(dialog).getByRole('heading', { name: 'New playlist' })).toBeInTheDocument();
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });
});
