import React, { useState } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { SuggestedVideo } from '@al-ummah/shared-types';
import VideoPicker, { type PickedVideo } from '../VideoPicker';
import { mergeSuggested } from '../suggest/SuggestedVideosRow';
import { suggestRequest } from '../suggest/client';
import { listVideos } from '@/lib/api/videos';
import { video } from './testUtils';

/** The Suggested row and the channel's list in one window (AUN-PLAYLIST-SUGGEST D23): a video stands there once. */
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: { playlistSuggestions: true } }), refreshFeatures: jest.fn() }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }),
}));
jest.mock('@/lib/api/videos', () => ({ listVideos: jest.fn() }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ref-1') }));
jest.mock('../suggest/client', () => ({ suggestRequest: jest.fn() }));

const list = listVideos as jest.Mock;
const ask = suggestRequest as jest.Mock;

function suggestion(id: string, number: number | null, extra: Partial<SuggestedVideo['video']> = {}): SuggestedVideo {
  return {
    reason: number === null ? 'related' : 'next_in_series', number,
    video: {
      id, title: `Lesson ${id}`, titleEn: null, titleAr: null, thumbnailUrl: null, durationSeconds: 90, number, isShort: false,
      visibility: 'public', isDraft: false, scheduledPublishAt: null, playlists: [], ...extra,
    },
  };
}

/** The channel's videos, paged by the API cursor (an offset), and the row's answer for a seed. */
let channel: ReturnType<typeof video>[];
let answers: (seed: string[]) => SuggestedVideo[];
function Harness() {
  const [selected, setSelected] = useState<PickedVideo[]>([]);
  return <VideoPicker channelId="ch" selected={selected} onChange={setSelected} pageSize={4} suggestions={{ playlistId: 'pl' }} />;
}

beforeEach(() => {
  jest.useFakeTimers();
  channel = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id) => video(id));
  answers = () => [];
  list.mockReset().mockImplementation(async ({ cursor, limit, q }: { cursor?: string; limit: number; q?: string }) => {
    const all = q ? channel.filter((v) => String(v.title).toLowerCase().includes(q.toLowerCase())) : channel;
    const start = Number(cursor ?? 0);
    return { data: all.slice(start, start + limit), cursor: start + limit < all.length ? String(start + limit) : '' };
  });
  ask.mockReset().mockImplementation(async (_locale: string, path: string) => ({ items: answers((new URLSearchParams(path.split('?')[1]).get('seed') ?? '').split(',').filter(Boolean)) }));
});
afterEach(() => jest.useRealTimers());

const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { jest.advanceTimersByTime(500); }); };
const idsOf = (testId: string) => screen.queryAllByTestId(testId).map((el) => el.getAttribute('data-video-id'));
const row = () => idsOf('picker-suggested-video');
const grid = () => idsOf('picker-video');
const tick = (testId: string, id: string) => fireEvent.click(within(screen.getAllByTestId(testId).find((el) => el.getAttribute('data-video-id') === id)!).getByRole('checkbox'));

it('a suggested video is not listed again below; the page is filled up and the next one goes on from there', async () => {
  answers = () => [suggestion('b', 2), suggestion('c', 3)];
  render(<Harness />);
  await settle();
  expect(row()).toEqual(['b', 'c']);
  expect(grid()).toEqual(['a', 'd', 'e', 'f']);
  fireEvent.click(screen.getByTestId('picker-next'));
  await settle();
  expect(grid()).toEqual(['g', 'h']);
  expect(screen.getByTestId('picker-next')).toBeDisabled();
});

it('"select all on this page" takes the listed videos only', async () => {
  answers = () => [suggestion('b', 2)];
  render(<Harness />);
  await settle();
  fireEvent.click(screen.getByTestId('picker-select-page'));
  expect(screen.getByTestId('picker-selected-count')).toHaveTextContent('4 selected');
  expect(screen.getByTestId('picker-select-page')).toBeChecked();
  await settle();
  expect(grid()).toEqual(['a', 'c', 'd', 'e']);
});

it('a search finds suggested videos too', async () => {
  answers = () => [suggestion('b', 2)];
  render(<Harness />);
  await settle();
  fireEvent.change(screen.getByTestId('picker-search'), { target: { value: 'lesson b' } });
  await settle();
  expect(grid()).toEqual(['b']);
  fireEvent.change(screen.getByTestId('picker-search'), { target: { value: '' } });
  await settle();
  expect(grid()).toEqual(['a', 'c', 'd', 'e']);
});

it('leaving a search that had more pages starts again at the first page of everything', async () => {
  answers = () => [suggestion('b', 2)];
  channel = [...channel.slice(0, 2), ...['x1', 'x2', 'x3', 'x4', 'x5', 'x6'].map((id) => video(id, { title: `Tafsir ${id}` })), ...channel.slice(2)];
  render(<Harness />);
  await settle();
  // The search shows a suggested video as well, so its page is short the moment the search is cleared
  channel[1] = video('b', { title: 'Tafsir b' });
  fireEvent.change(screen.getByTestId('picker-search'), { target: { value: 'tafsir' } });
  await settle();
  expect(grid()).toEqual(['b', 'x1', 'x2', 'x3']);
  fireEvent.change(screen.getByTestId('picker-search'), { target: { value: '' } });
  await settle();
  expect(grid()).toEqual(['a', 'x1', 'x2', 'x3']);
  expect(screen.getByTestId('picker-list')).toHaveAttribute('aria-busy', 'false');
});

it('ticking in the row keeps every other suggestion in its place, and what leaves the row is in the list', async () => {
  // The clip has episode 3's number: with the episode ticked that number is no longer missing
  answers = (seed) => [suggestion('b', 2), suggestion('c', 3), suggestion('clip', 3, { durationSeconds: 20 }), suggestion('d', 4), suggestion('e', 5)]
    .filter((i) => !seed.includes(i.video.id) && !(seed.includes('c') && i.video.id === 'clip'));
  channel = [video('clip', { duration: 20 }), ...channel];
  render(<Harness />);
  await settle();
  expect(row()).toEqual(['b', 'c', 'clip', 'd', 'e']);
  expect(grid()).not.toContain('clip');
  tick('picker-suggested-video', 'c');
  await settle();
  expect(row()).toEqual(['b', 'c', 'd', 'e']);
  expect(grid()[0]).toBe('clip');
  expect(screen.getByTestId('picker-selected-count')).toHaveTextContent('1 selected');
});

it('ticking in the list moves nothing there until the pointer leaves it', async () => {
  answers = (seed) => (seed.includes('e') ? [suggestion('f', 6)] : [suggestion('b', 2)]);
  render(<Harness />);
  await settle();
  expect(grid()).toEqual(['a', 'c', 'd', 'e']);
  tick('picker-video', 'e');
  await settle();
  expect([row(), grid()]).toEqual([['b'], ['a', 'c', 'd', 'e']]);
  fireEvent.mouseLeave(screen.getByTestId('picker-list'));
  await settle();
  expect(row()).toEqual(['f']);
  expect(grid()).toEqual(['a', 'b', 'c', 'd', 'e']);
});

it('a channel whose videos are all suggested does not say it has none', async () => {
  channel = [video('a'), video('b')];
  answers = () => [suggestion('a', 1), suggestion('b', 2)];
  render(<Harness />);
  await settle();
  expect(grid()).toEqual([]);
  expect(screen.queryByText('This channel has no videos yet.')).toBeNull();
});

it('two uploads of one title in the list show when each was uploaded; other videos don’t', async () => {
  channel = [video('a', { title: 'Fiqh ｜ 1' }), video('b', { title: 'Fiqh | 1', dateCreated: '2026-11-05T00:00:00.000Z' }), video('c')];
  render(<Harness />);
  await settle();
  const dates = screen.getAllByTestId('picker-video').map((el) => within(el).queryByTestId('picker-video-uploaded')?.textContent ?? null);
  expect(dates[0]).toMatch(/2026/);
  expect(dates[1]).toMatch(/2026/);
  expect(dates[0]).not.toBe(dates[1]);
  expect(dates[2]).toBeNull();
});

it('a video read twice by the cursor is one row', async () => {
  list.mockReset()
    .mockResolvedValueOnce({ data: [video('a'), video('b')], cursor: '2' })
    .mockResolvedValueOnce({ data: [video('b'), video('c')], cursor: '4' })
    .mockResolvedValueOnce({ data: [video('d')], cursor: '' });
  render(<Harness />);
  await settle();
  expect(grid()).toEqual(['a', 'b', 'c', 'd']);
});

describe('one id is never in the row twice', () => {
  const ids = (items: SuggestedVideo[]) => items.map((i) => i.video.id);

  it('whatever the answer repeats and whatever was ticked', () => {
    const [b, c] = [suggestion('b', 2), suggestion('c', 3)];
    expect(ids(mergeSuggested([], [b, b, c], new Set()))).toEqual(['b', 'c']);
    expect(ids(mergeSuggested([b, c], [c, b, c], new Set(['b'])))).toEqual(['b', 'c']);
  });

  it('with an older answer arriving after a newer one', async () => {
    const waiting: ((v: { items: SuggestedVideo[] }) => void)[] = [];
    ask.mockReset().mockImplementationOnce(async () => ({ items: [suggestion('b', 2), suggestion('c', 3)] }))
      .mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
    render(<Harness />);
    await settle();
    tick('picker-suggested-video', 'b');
    await settle();
    tick('picker-suggested-video', 'c');
    await settle();
    expect(waiting).toHaveLength(2);
    await act(async () => { waiting[1]({ items: [suggestion('d', 4)] }); });
    await act(async () => { waiting[0]({ items: [suggestion('c', 3), suggestion('old', 9)] }); });
    expect(row()).toEqual(['b', 'c', 'd']);
  });
});
