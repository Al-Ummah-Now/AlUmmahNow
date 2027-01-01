import React, { useState } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { EN_TRANSLATIONS as en } from '@/lib/i18n/translations/en';
import VideoPicker, { type PickedVideo } from '../VideoPicker';
import { listVideos } from '@/lib/api/videos';
import { reportError } from '@/lib/errors/reporter';
import { video } from './testUtils';

/** Searching in the picker: the box and the list are one search, and say what it is doing. */
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: {} }), refreshFeatures: jest.fn() }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }),
}));
jest.mock('@/lib/api/videos', () => ({ listVideos: jest.fn() }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ref-1') }));

const list = listVideos as jest.Mock;
type Ask = { q?: string; cursor?: string };
type Answer = { data: ReturnType<typeof video>[]; cursor: string | null };
/** What the API answers to a search, and how long it takes */
let answer: (ask: Ask) => Answer | Error;
let delay = 0;

function Harness() {
  const [selected, setSelected] = useState<PickedVideo[]>([]);
  return <VideoPicker channelId="ch" selected={selected} onChange={setSelected} pageSize={3} />;
}

beforeEach(() => {
  jest.useFakeTimers();
  delay = 0;
  (reportError as jest.Mock).mockClear();
  list.mockReset().mockImplementation(async (ask: Ask) => {
    if (!ask.q) return { data: [video('a'), video('b')], cursor: null };
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const result = answer(ask);
    if (result instanceof Error) throw result;
    return result;
  });
});
afterEach(() => jest.useRealTimers());

/** In steps, as React renders only between them */
const wait = async (ms: number) => {
  for (let left = ms; left >= 0; left -= 50) await act(async () => { await jest.advanceTimersByTimeAsync(Math.min(50, left)); });
};
const type = (value: string) => fireEvent.change(screen.getByTestId('picker-search'), { target: { value } });
const box = () => screen.getByTestId('picker-suggestions');
const inBox = () => within(box()).queryAllByTestId('picker-suggestion').map((el) => el.getAttribute('data-option-id'));
const inList = () => screen.queryAllByTestId('picker-video').map((el) => el.getAttribute('data-video-id'));
const searches = () => list.mock.calls.filter(([ask]) => ask.q);
const open = async () => { render(<Harness />); await wait(500); };

it('the box finds what the list finds when the first answers are empty with a cursor', async () => {
  answer = ({ cursor }) => (cursor === 'c2' ? { data: [video('old')], cursor: null } : { data: [], cursor: cursor ? 'c2' : 'c1' });
  await open();
  type('lesson');
  await wait(1000);
  expect(inList()).toEqual(['old']);
  expect(inBox()).toEqual(['old']);
});

it('the box and the list share one search', async () => {
  answer = () => ({ data: [video('x')], cursor: null });
  await open();
  type('x');
  await wait(1000);
  expect([inBox(), inList()]).toEqual([['x'], ['x']]);
  expect(searches()).toHaveLength(1);
});

it('a new letter ends the search before it: its next pages are not read', async () => {
  delay = 400;
  answer = ({ q, cursor }) => (q === 'ta' ? { data: [video('x')], cursor: null } : { data: [], cursor: `${cursor ?? ''}c` });
  await open();
  type('t');
  await wait(300);
  type('ta');
  await wait(2000);
  expect(searches().map(([ask]) => ask.q)).toEqual(['t', 'ta']);
  expect(inList()).toEqual(['x']);
});

it('says it is searching from the first letter until the answer, in both; "no matches" only then', async () => {
  delay = 1000;
  answer = () => ({ data: [], cursor: null });
  await open();
  expect(inList()).toEqual(['a', 'b']);
  type('z');
  for (const ms of [0, 250, 500]) {
    await wait(ms);
    expect(within(box()).getByTestId('autocomplete-loading')).toBeVisible();
    expect(screen.getByTestId('autocomplete-status')).toHaveTextContent(en.autocomplete.searching);
    expect(screen.getByTestId('picker-loading')).toHaveAttribute('aria-busy', 'true');
    // The videos from before the search are not its answer
    expect(inList()).toEqual([]);
    expect(screen.queryByTestId('autocomplete-no-matches')).toBeNull();
    expect(screen.queryByText(en.playlistTools.noMatches)).toBeNull();
  }
  await wait(1000);
  expect(screen.queryByTestId('autocomplete-loading')).toBeNull();
  expect(screen.queryByTestId('picker-loading')).toBeNull();
  expect(screen.getByTestId('autocomplete-no-matches')).toBeVisible();
  expect(screen.getByText(en.playlistTools.noMatches)).toBeInTheDocument();
});

it('a failed search says so in both, and trying again in one answers both', async () => {
  answer = () => new Error('boom');
  await open();
  type('x');
  await wait(1000);
  expect(within(box()).getByTestId('autocomplete-error')).toHaveTextContent(en.playlistTools.loadVideosFailed);
  expect(screen.getByRole('alert')).toHaveTextContent(en.playlistTools.loadVideosFailed);
  expect(screen.queryByTestId('autocomplete-no-matches')).toBeNull();
  expect(reportError).toHaveBeenCalledTimes(1);
  answer = () => ({ data: [video('x')], cursor: null });
  fireEvent.click(screen.getByTestId('autocomplete-retry'));
  await wait(1000);
  expect([inBox(), inList()]).toEqual([['x'], ['x']]);
  expect(searches()).toHaveLength(2);

  answer = () => new Error('boom');
  type('xy');
  await wait(1000);
  answer = () => ({ data: [video('xy')], cursor: null });
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button'));
  await wait(1000);
  expect([inBox(), inList()]).toEqual([['xy'], ['xy']]);
});

it('a search that stops early says there may be more, and the next page goes on', async () => {
  let n = 0;
  answer = () => (++n > 8 ? { data: [video('far')], cursor: null } : { data: [], cursor: `c${n}` });
  await open();
  type('far');
  await wait(1000);
  expect(within(box()).getByTestId('autocomplete-no-matches')).toHaveTextContent(en.playlistTools.noMatchesYet);
  expect(screen.getByTestId('picker-none')).toHaveTextContent(en.playlistTools.noMatchesYet);
  expect(screen.getByTestId('autocomplete-status')).toHaveTextContent(en.playlistTools.noMatchesYet);
  fireEvent.click(screen.getByTestId('picker-next'));
  await wait(1000);
  expect(inList()).toEqual(['far']);
});

it('a search typed on a later page starts at its own first page', async () => {
  answer = ({ q, cursor }) => (q === 'x' && !cursor ? { data: [video('x1'), video('x2'), video('x3')], cursor: 'p2' } : { data: [video(`${q}-${cursor ?? 'first'}`)], cursor: null });
  await open();
  type('x');
  await wait(1000);
  fireEvent.click(screen.getByTestId('picker-next'));
  await wait(1000);
  expect(inList()).toEqual(['x-p2']);
  type('xy');
  await wait(1000);
  expect(inList()).toEqual(['xy-first']);
  expect(screen.getByTestId('picker-page')).toHaveTextContent('Page 1');
  expect(searches().filter(([ask]) => ask.q === 'xy')).toHaveLength(1);
});
