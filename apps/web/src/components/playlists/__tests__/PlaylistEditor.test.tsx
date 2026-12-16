import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import PlaylistEditor from '../PlaylistEditor';
import {
  addVideosToPlaylist,
  getPlaylistAddJob,
  getPlaylistManageItems,
  removeVideosFromPlaylist,
  reorderPlaylistVideos,
  savePlaylist,
} from '@/lib/api/playlists';
import { listVideos } from '@/lib/api/videos';
import { reportError } from '@/lib/errors/reporter';
import { video } from './testUtils';

// Suggested playlists (AUN-PLAYLIST-SUGGEST) off: these tests cover the tools without them
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: {} }), refreshFeatures: jest.fn() }));
jest.mock('@/components/duplicates/PlaylistDuplicates', () => ({
  PlaylistDuplicates: () => null,
}));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }),
}));
jest.mock('@/lib/api/playlists', () => ({
  addVideosToPlaylist: jest.fn(), getPlaylistAddJob: jest.fn(), retryPlaylistAddJob: jest.fn(), getPlaylistManageItems: jest.fn(),
  removeVideosFromPlaylist: jest.fn(), reorderPlaylistVideos: jest.fn(), savePlaylist: jest.fn(),
}));
jest.mock('@/lib/api/videos', () => ({ listVideos: jest.fn() }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ref-4') }));

const meta = (extra: Record<string, unknown> = {}) => ({ id: 'pl', title: 'Tafsir', isPublic: true, channelId: 'ch', videosCount: 3, sortMode: 'manual', sortField: 'added', sortDirection: 'desc', ...extra });
const item = (id: string, position: number, extra: Record<string, unknown> | null = {}) => ({ id, position, video: extra === null ? null : { ...video(id), ...extra } });
const page = (items: unknown[], nextOffset: number | null, extra: Record<string, unknown> = {}) => ({ ok: true, data: { playlist: meta(extra), items, nextOffset } });
const order = () => screen.getAllByTestId('playlist-item').map((el) => el.getAttribute('data-video-id'));

beforeEach(() => {
  jest.clearAllMocks();
  (listVideos as jest.Mock).mockResolvedValue({ data: [video('a'), video('d')], cursor: null });
});

async function renderEditor(extra?: Record<string, unknown>) {
  (getPlaylistManageItems as jest.Mock)
    .mockResolvedValueOnce(page([item('a', 0), item('b', 1, { isShort: true })], 2, extra))
    .mockResolvedValueOnce(page([item('gone', 2, null)], null, extra));
  render(<PlaylistEditor channelId="ch" playlistId="pl" />);
  await screen.findByTestId('playlist-editor');
}

it('loads every page of the playlist, with its count and unavailable rows', async () => {
  await renderEditor();
  expect(getPlaylistManageItems).toHaveBeenNthCalledWith(2, 'pl', { offset: 2, limit: 100 }, { channelId: 'ch' });
  expect(order()).toEqual(['a', 'b', 'gone']);
  expect(screen.getByTestId('playlist-item-count')).toHaveTextContent('3 videos');
  expect(screen.getByText('Video unavailable')).toBeInTheDocument();
  // Manual: drag handles with names, and move buttons
  expect(screen.getByRole('button', { name: 'Reorder Lesson a' })).toBeInTheDocument();
});

it('Move down saves the new order at once; the stored order wins', async () => {
  await renderEditor();
  (reorderPlaylistVideos as jest.Mock).mockResolvedValue({ ok: true, data: { videos: ['b', 'a', 'gone'] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Move Lesson a down' })); });
  expect(reorderPlaylistVideos).toHaveBeenCalledWith('pl', ['b', 'a', 'gone'], { channelId: 'ch' });
  expect(order()).toEqual(['b', 'a', 'gone']);
  expect(screen.getByText('Order saved')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Move Lesson b up' })).toBeDisabled();
});

it('Alt+Down on a row moves it (the bulk-rename shortcut) and saves', async () => {
  await renderEditor();
  (reorderPlaylistVideos as jest.Mock).mockResolvedValue({ ok: true, data: { videos: ['b', 'a', 'gone'] } });
  const row = screen.getAllByTestId('playlist-item')[0];
  await act(async () => { fireEvent.keyDown(row, { key: 'ArrowDown', altKey: true }); });
  expect(reorderPlaylistVideos).toHaveBeenCalledWith('pl', ['b', 'a', 'gone'], { channelId: 'ch' });
  // Without Alt the arrows are left to the drag handle
  (reorderPlaylistVideos as jest.Mock).mockClear();
  await act(async () => { fireEvent.keyDown(screen.getAllByTestId('playlist-item')[0], { key: 'ArrowDown' }); });
  expect(reorderPlaylistVideos).not.toHaveBeenCalled();
});

it('a failed reorder puts the order back and says so', async () => {
  await renderEditor();
  (reorderPlaylistVideos as jest.Mock).mockResolvedValue({ ok: false, status: 500 });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Move Lesson b up' })); });
  expect(order()).toEqual(['a', 'b', 'gone']);
  expect(screen.getByRole('alert')).toHaveTextContent('Could not update the playlist');
  expect(reportError).toHaveBeenCalled();
});

it('automatic order: no handles or move buttons, a hint instead', async () => {
  await renderEditor({ sortMode: 'auto', sortField: 'views', sortDirection: 'desc' });
  expect(screen.queryByTestId('playlist-item-handle')).toBeNull();
  expect(screen.queryByTestId('playlist-item-up')).toBeNull();
  expect(screen.getByText(/sorted automatically/)).toBeInTheDocument();
  expect(screen.getByTestId('sort-field')).toHaveValue('views');
});

it('changing the order saves it and reloads the server order', async () => {
  await renderEditor();
  (savePlaylist as jest.Mock).mockResolvedValue({ ok: true, data: { playlist: {} } });
  (getPlaylistManageItems as jest.Mock).mockResolvedValueOnce(page([item('b', 0), item('a', 1)], null, { sortMode: 'auto', sortField: 'added', sortDirection: 'desc' }));
  await act(async () => { fireEvent.click(screen.getByRole('radio', { name: /Automatic/ })); });
  expect(savePlaylist).toHaveBeenCalledWith('pl', { sortMode: 'auto', sortField: 'added', sortDirection: 'desc' }, { channelId: 'ch' });
  expect(order()).toEqual(['b', 'a']);
  expect(screen.getByText('Order updated')).toBeInTheDocument();
  expect(screen.queryByTestId('playlist-item-handle')).toBeNull();
});

it('remove takes the video out (unavailable ones too)', async () => {
  await renderEditor();
  (removeVideosFromPlaylist as jest.Mock).mockResolvedValue({ ok: true, data: { removed: 1, videosCount: 2 } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove Video unavailable from the playlist' })); });
  // The in-app confirm dialog asks first
  expect(removeVideosFromPlaylist).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByTestId('playlist-editor-remove-dialog-confirm')); });
  expect(removeVideosFromPlaylist).toHaveBeenCalledWith('pl', ['gone'], { channelId: 'ch' });
  expect(order()).toEqual(['a', 'b']);
});

it('add videos: the picker marks what is already in it, then one bulk add and a reload', async () => {
  await renderEditor();
  (addVideosToPlaylist as jest.Mock).mockResolvedValue({ ok: true, data: { status: 'done', added: 1, alreadyInPlaylist: 0, notInChannel: 0, pending: 0, videosCount: 4 } });
  (getPlaylistManageItems as jest.Mock).mockResolvedValue(page([item('a', 0), item('b', 1), item('gone', 2, null), item('d', 3)], null));
  fireEvent.click(screen.getByTestId('playlist-add-videos'));
  const panel = await screen.findByTestId('playlist-add-panel');
  const rows = await within(panel).findAllByTestId('picker-video');
  expect(within(rows[0]).getByRole('checkbox')).toBeDisabled();
  fireEvent.click(within(rows[1]).getByRole('checkbox'));
  await act(async () => { fireEvent.click(screen.getByTestId('playlist-add-submit')); });
  expect(addVideosToPlaylist).toHaveBeenCalledWith('pl', ['d'], { channelId: 'ch' });
  expect(screen.getByText('Added 1 video to Tafsir.')).toBeInTheDocument();
  expect(order()).toEqual(['a', 'b', 'gone', 'd']);
});

it('details: an existing single-language name fills its language; the other stays empty', async () => {
  await renderEditor();
  expect(screen.getByRole('textbox', { name: 'Name (English)' })).toHaveValue('Tafsir');
  expect(screen.getByRole('textbox', { name: 'Name (Arabic)' })).toHaveValue('');
});

it('details: English and Arabic names and descriptions are saved separately', async () => {
  await renderEditor({ titleLocalized: { en: 'Tafsir', ar: 'تفسير' }, description: 'About', descriptionLocalized: { en: 'About' } });
  expect(screen.getByRole('textbox', { name: 'Name (Arabic)' })).toHaveValue('تفسير');
  (savePlaylist as jest.Mock).mockResolvedValue({ ok: true, data: { playlist: {} } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Name (Arabic)' }), { target: { value: 'التفسير' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Description (Arabic)' }), { target: { value: 'نبذة' } });
  await act(async () => { fireEvent.click(screen.getByTestId('playlist-details-save')); });
  expect(savePlaylist).toHaveBeenCalledWith('pl', expect.objectContaining({
    title: 'Tafsir', titleLocalized: { en: 'Tafsir', ar: 'التفسير' }, description: 'About', descriptionLocalized: { en: 'About', ar: 'نبذة' },
  }), { channelId: 'ch' });
});

it('details: saves name, visibility and the chosen cover video', async () => {
  await renderEditor();
  (savePlaylist as jest.Mock).mockResolvedValue({ ok: true, data: { playlist: {} } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Name (English)' }), { target: { value: 'Tafsir 2' } });
  fireEvent.click(screen.getByRole('radio', { name: /^Private/ }));
  fireEvent.click(screen.getByRole('radio', { name: 'Use the thumbnail of Lesson b' }));
  await act(async () => { fireEvent.click(screen.getByTestId('playlist-details-save')); });
  expect(savePlaylist).toHaveBeenCalledWith('pl', { title: 'Tafsir 2', titleLocalized: { en: 'Tafsir 2' }, description: '', descriptionLocalized: {}, isPublic: false, visibility: 'private', coverVideoId: 'b' }, { channelId: 'ch' });
  expect(screen.getByText('Changes saved')).toBeInTheDocument();
});

it('details: unlisted is saved as link-only', async () => {
  await renderEditor();
  (savePlaylist as jest.Mock).mockResolvedValue({ ok: true, data: { playlist: {} } });
  fireEvent.click(screen.getByRole('radio', { name: /^Unlisted/ }));
  await act(async () => { fireEvent.click(screen.getByTestId('playlist-details-save')); });
  expect(savePlaylist).toHaveBeenCalledWith('pl', expect.objectContaining({ isPublic: false, visibility: 'unlisted' }), { channelId: 'ch' });
});

it('follows a background add started by the create form', async () => {
  (getPlaylistManageItems as jest.Mock).mockResolvedValue(page([item('a', 0)], null));
  (getPlaylistAddJob as jest.Mock).mockResolvedValue({ ok: true, data: { id: 'j1', playlistId: 'pl', status: 'running', total: 500, processed: 200, added: 200, notInChannel: 0, updatedAt: '' } });
  render(<PlaylistEditor channelId="ch" playlistId="pl" initialJobId="j1" />);
  expect(await screen.findByText('200 of 500 done')).toBeInTheDocument();
});

it('a playlist that cannot be loaded: friendly error with Try again', async () => {
  (getPlaylistManageItems as jest.Mock).mockResolvedValueOnce({ ok: false, status: 500 }).mockResolvedValueOnce(page([item('a', 0)], null));
  render(<PlaylistEditor channelId="ch" playlistId="pl" />);
  expect(await screen.findByTestId('playlist-editor-error')).toHaveTextContent("Could not load the playlist’s videos");
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  expect(await screen.findByTestId('playlist-editor')).toBeInTheDocument();
});

// ── Jumps and flicker (owner 2026-12-16: "jump flicker on order change", "also jump on adding videos") ──

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

/** Every state the list goes through: order, status line, dimmed, handles, whether the status slot is there. */
function recordTimeline() {
  const frames: { order: string; status: string; dim: boolean; handles: number; slot: boolean }[] = [];
  const snap = () => {
    const list = document.querySelector('[data-testid="playlist-items"]');
    const frame = {
      order: [...document.querySelectorAll('[data-testid="playlist-item"]')].map((el) => el.getAttribute('data-video-id')).join(','),
      status: document.querySelector('[data-testid="playlist-list-status"]')?.textContent ?? '',
      dim: Boolean(list?.className.includes('opacity')),
      handles: document.querySelectorAll('[data-testid="playlist-item-handle"]').length,
      slot: Boolean(document.querySelector('[data-testid="playlist-list-status"]')),
    };
    const last = frames.at(-1);
    if (!last || JSON.stringify(last) !== JSON.stringify(frame)) frames.push(frame);
  };
  snap();
  const observer = new MutationObserver(snap);
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  return { frames, stop: () => { snap(); observer.disconnect(); } };
}

it('a move never shows the old order again and keeps the status line in its place', async () => {
  await renderEditor();
  const timeline = recordTimeline();
  for (const expected of [['b', 'a', 'gone'], ['b', 'gone', 'a']]) {
    const save = deferred<unknown>();
    (reorderPlaylistVideos as jest.Mock).mockReturnValueOnce(save.promise);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Move Lesson a down' })); });
    expect(order()).toEqual(expected);
    await act(async () => { save.resolve({ ok: true, data: { videos: expected } }); });
  }
  timeline.stop();
  const orders = timeline.frames.map((f) => f.order);
  // a,b,gone → b,a,gone → b,gone,a and never back
  expect(orders.filter((o, i) => o !== orders[i - 1])).toEqual(['a,b,gone', 'b,a,gone', 'b,gone,a']);
  expect(timeline.frames.every((f) => f.slot && !f.dim)).toBe(true);
});

it('a moved row keeps the focus (the partner button at the bottom)', async () => {
  await renderEditor();
  (reorderPlaylistVideos as jest.Mock).mockResolvedValueOnce({ ok: true, data: { videos: ['b', 'a', 'gone'] } });
  const down = screen.getByRole('button', { name: 'Move Lesson a down' });
  down.focus();
  await act(async () => { fireEvent.click(down); });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Lesson a down' })));
  // While saving the buttons refuse clicks without being disabled (a disabled button drops the focus)
  const save = deferred<unknown>();
  (reorderPlaylistVideos as jest.Mock).mockReturnValueOnce(save.promise);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Move Lesson a down' })); });
  const last = screen.getByRole('button', { name: 'Move Lesson a down' });
  expect(last).toBeDisabled(); // now the bottom row
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Lesson a up' })));
  expect(screen.getByRole('button', { name: 'Move Lesson a up' })).toHaveAttribute('aria-disabled', 'true');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Move Lesson a up' })); });
  expect(reorderPlaylistVideos).toHaveBeenCalledTimes(2);
  await act(async () => { save.resolve({ ok: true, data: { videos: ['b', 'gone', 'a'] } }); });
});

it('a reload already on its way cannot put the old order back', async () => {
  (getPlaylistManageItems as jest.Mock).mockResolvedValueOnce(page([item('a', 0), item('b', 1)], null));
  (getPlaylistAddJob as jest.Mock).mockResolvedValue({ ok: true, data: { id: 'j1', playlistId: 'pl', status: 'succeeded', total: 1, processed: 1, added: 1, notInChannel: 0, updatedAt: '' } });
  const stale = deferred<unknown>();
  (getPlaylistManageItems as jest.Mock).mockReturnValueOnce(stale.promise);
  render(<PlaylistEditor channelId="ch" playlistId="pl" initialJobId="j1" />);
  await screen.findByTestId('playlist-editor');
  // The finished job's reload is on its way when the creator moves a row
  await waitFor(() => expect(getPlaylistManageItems).toHaveBeenCalledTimes(2));
  // Saved before the job's video reached the stored list
  (reorderPlaylistVideos as jest.Mock).mockResolvedValueOnce({ ok: true, data: { videos: ['b', 'a'] } });
  (getPlaylistManageItems as jest.Mock).mockResolvedValueOnce(page([item('b', 0), item('a', 1), item('c', 2)], null));
  const timeline = recordTimeline();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Move Lesson a down' })); });
  // The reload read before the move answers late, with the old order
  await act(async () => { stale.resolve(page([item('a', 0), item('b', 1), item('c', 2)], null)); });
  await waitFor(() => expect(order()).toEqual(['b', 'a', 'c']));
  timeline.stop();
  const moved = timeline.frames.findIndex((f) => f.order.startsWith('b,a'));
  expect(moved).toBeGreaterThan(-1);
  expect(timeline.frames.slice(moved).some((f) => f.order.startsWith('a,b'))).toBe(false);
});

it('switching to automatic changes the order, the controls and the status in one update, without dimming', async () => {
  await renderEditor();
  const timeline = recordTimeline();
  const saved = deferred<unknown>();
  const reloaded = deferred<unknown>();
  (savePlaylist as jest.Mock).mockReturnValueOnce(saved.promise);
  (getPlaylistManageItems as jest.Mock).mockReturnValueOnce(reloaded.promise);
  await act(async () => { fireEvent.click(screen.getByRole('radio', { name: /Automatic/ })); });
  await act(async () => { saved.resolve({ ok: true, data: { playlist: {} } }); });
  await act(async () => { reloaded.resolve(page([item('b', 0), item('a', 1)], null, { sortMode: 'auto' })); });
  timeline.stop();
  const settled = timeline.frames.at(-1)!;
  expect(settled).toMatchObject({ order: 'b,a', status: 'Order updated', handles: 0 });
  // Never "Order updated" over the old rows, never the new rows with handles, never dimmed
  expect(timeline.frames.filter((f) => f.status === 'Order updated').every((f) => f.order === 'b,a' && f.handles === 0)).toBe(true);
  expect(timeline.frames.some((f) => f.dim)).toBe(false);
});

it('adding videos: the new row lands at the end in one update and the focus returns to Add videos', async () => {
  await renderEditor();
  (addVideosToPlaylist as jest.Mock).mockResolvedValue({ ok: true, data: { status: 'done', added: 1, alreadyInPlaylist: 0, notInChannel: 0, pending: 0, videosCount: 4 } });
  const reloaded = deferred<unknown>();
  (getPlaylistManageItems as jest.Mock).mockReturnValueOnce(reloaded.promise);
  fireEvent.click(screen.getByTestId('playlist-add-videos'));
  const panel = await screen.findByTestId('playlist-add-panel');
  const rows = await within(panel).findAllByTestId('picker-video');
  fireEvent.click(within(rows[1]).getByRole('checkbox'));
  const timeline = recordTimeline();
  await act(async () => { fireEvent.click(screen.getByTestId('playlist-add-submit')); });
  expect(document.activeElement).toBe(screen.getByTestId('playlist-add-videos'));
  await act(async () => { reloaded.resolve(page([item('a', 0), item('b', 1), item('gone', 2, null), item('d', 3)], null)); });
  timeline.stop();
  const orders = timeline.frames.map((f) => f.order).filter((o, i, all) => o !== all[i - 1]);
  expect(orders).toEqual(['a,b,gone', 'a,b,gone,d']);
  expect(timeline.frames.some((f) => f.dim)).toBe(false);
});

it('titles are never clamped: a long series title is shown whole', async () => {
  const long = 'شرح كتاب زاد المستقنع المجلس العاشر';
  (getPlaylistManageItems as jest.Mock).mockResolvedValueOnce(page([item('a', 0, { title: long })], null));
  render(<PlaylistEditor channelId="ch" playlistId="pl" />);
  const title = await screen.findByTestId('playlist-item-title');
  expect(title).toHaveTextContent(long);
  expect(title.className).not.toMatch(/line-clamp|truncate/);
});

it('automatic → manual keeps the order shown: no other order appears while the switch is saved', async () => {
  await renderEditor({ sortMode: 'auto', sortField: 'title', sortDirection: 'asc' });
  expect(order()).toEqual(['a', 'b', 'gone']);
  const timeline = recordTimeline();
  const saved = deferred<unknown>();
  const reloaded = deferred<unknown>();
  (savePlaylist as jest.Mock).mockReturnValueOnce(saved.promise);
  (getPlaylistManageItems as jest.Mock).mockReturnValueOnce(reloaded.promise);
  await act(async () => { fireEvent.click(screen.getByRole('radio', { name: /Manual/ })); });
  await act(async () => { saved.resolve({ ok: true, data: { playlist: {} } }); });
  await act(async () => { reloaded.resolve(page([item('a', 0), item('b', 1), item('gone', 2, null)], null)); });
  timeline.stop();
  expect(new Set(timeline.frames.map((f) => f.order))).toEqual(new Set(['a,b,gone']));
  expect(savePlaylist).toHaveBeenCalledWith('pl', expect.objectContaining({ sortMode: 'manual' }), { channelId: 'ch' });
  expect(timeline.frames.at(-1)).toMatchObject({ handles: 3, status: 'Order updated' });
});
