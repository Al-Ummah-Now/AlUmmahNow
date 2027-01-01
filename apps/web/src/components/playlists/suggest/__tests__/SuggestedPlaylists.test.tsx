import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PlaylistSuggestion, PlaylistSuggestionMember, PlaylistSuggestionSummary, SuggestedVideo } from '@al-ummah/shared-types';
import { SuggestedPlaylists, SuggestedPlaylistsBanner } from '../SuggestedPlaylists';
import { SuggestedVideosRow, useSuggestedVideos } from '../SuggestedVideosRow';
import { suggestRequest, SuggestApiError } from '../client';
import { createManagedPlaylist } from '@/lib/api/playlists';
import type { PickedVideo } from '../../VideoPicker';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: jest.requireActual('@/lib/i18n').getTranslations(mockLang), lang: mockLang, isRTL: mockLang === 'ar' }) }));
jest.mock('@/components/common/AppLink', () => ({ __esModule: true, default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
jest.mock('@/lib/api/playlists', () => ({ createManagedPlaylist: jest.fn() }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ref-1') }));
jest.mock('../client', () => {
  class SuggestApiError extends Error { constructor(readonly code: string, message: string) { super(message); } }
  return {
    SuggestApiError,
    suggestRequest: jest.fn(),
    suggestJobActive: (job: { status: string } | null) => !!job && ['queued', 'running', 'retrying'].includes(job.status),
    useSuggestJob: () => undefined,
  };
});

const request = suggestRequest as jest.Mock;
const create = createManagedPlaylist as jest.Mock;

function member(n: number, extra: Partial<PlaylistSuggestionMember> = {}): PlaylistSuggestionMember {
  return {
    id: `v${n}`, title: `Lesson ${n}: Purification`, titleEn: `Lesson ${n}: Purification`, titleAr: null,
    thumbnailUrl: null, durationSeconds: 600, number: n, isShort: false, visibility: 'public', isDraft: false,
    scheduledPublishAt: null, playlists: [], ...extra,
  };
}

const summary: PlaylistSuggestionSummary = {
  id: 's1', revision: 'r1', kind: 'series', title: 'Lesson: Purification', titleEn: 'Lesson: Purification', titleAr: 'الدرس: الطهارة',
  memberCount: 3, numbers: { first: 1, last: 3 }, previews: [], dismissed: false,
};
const detail: PlaylistSuggestion = {
  ...summary,
  members: [member(1), member(2, { visibility: 'private', playlists: [{ id: 'p0', title: 'Old' }] }), member(3)],
  moreCount: 0,
};

function routes(extra: Record<string, unknown> = {}) {
  request.mockImplementation(async (_locale: string, suffix: string, body?: object) => {
    for (const [key, value] of Object.entries(extra)) if (suffix.startsWith(key)) {
      if (value instanceof Error) throw value;
      return typeof value === 'function' ? (value as (b?: object) => unknown)(body) : value;
    }
    if (suffix.startsWith('?')) return { items: [summary], nextCursor: null, lastScannedAt: null, activeJob: null };
    if (suffix.startsWith('/s1?')) return detail;
    return {};
  });
}

beforeEach(() => {
  mockLang = 'en';
  request.mockReset();
  create.mockReset();
});

it('lists a suggestion with its kind, count and number range, and the other language name', async () => {
  routes();
  render(<SuggestedPlaylists channelId="ch" />);
  const card = await screen.findByTestId('suggestion-card');
  expect(within(card).getByTestId('suggestion-kind')).toHaveTextContent('Series');
  expect(within(card).getByTestId('suggestion-meta')).toHaveTextContent('3 videos · Numbers 1–3');
  expect(within(card).getByTestId('suggestion-title')).toHaveTextContent('Lesson: Purification');
  expect(within(card).getByText('الدرس: الطهارة')).toBeInTheDocument();
  expect(request).toHaveBeenCalledWith('en', '?channelId=ch&status=open', undefined, expect.anything());
});

it('creates the playlist in order without the unticked video, then records it and drops the card', async () => {
  routes();
  create.mockResolvedValue({ ok: true, data: { playlist: { id: 'pl-new' } } });
  render(<SuggestedPlaylists channelId="ch" />);
  fireEvent.click(await screen.findByTestId('suggestion-review-toggle'));
  const rows = await screen.findAllByTestId('suggestion-member');
  // The private one shows its badge and the playlist it is already in
  expect(within(rows[1]).getByText('Private')).toBeInTheDocument();
  expect(within(rows[1]).getByText('In «Old»')).toBeInTheDocument();
  fireEvent.click(within(rows[1]).getByRole('checkbox'));
  fireEvent.click(screen.getByTestId('suggestion-visibility-unlisted'));
  expect(screen.getByTestId('suggestion-create')).toHaveTextContent('Create playlist (2)');
  await act(async () => { fireEvent.click(screen.getByTestId('suggestion-create')); });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    title: 'Lesson: Purification', videoIds: ['v1', 'v3'], visibility: 'unlisted', isPublic: false, sortMode: 'manual',
    titleLocalized: { en: 'Lesson: Purification', ar: 'الدرس: الطهارة' },
  }), { channelId: 'ch' });
  expect(request).toHaveBeenCalledWith('en', '/s1/accept', { channelId: 'ch', playlistId: 'pl-new' });
  expect(await screen.findByTestId('suggestion-created')).toHaveTextContent('Created “\u2068Lesson: Purification\u2069”');
  expect(screen.getByRole('link', { name: 'Open playlist' })).toHaveAttribute('href', '/en/studio/ch/playlists/pl-new');
  expect(screen.queryByTestId('suggestion-card')).not.toBeInTheDocument();
});

it('refuses to create without a name or without a ticked video', async () => {
  routes();
  render(<SuggestedPlaylists channelId="ch" />);
  fireEvent.click(await screen.findByTestId('suggestion-review-toggle'));
  await screen.findAllByTestId('suggestion-member');
  fireEvent.change(screen.getByTestId('suggestion-title-en'), { target: { value: ' ' } });
  fireEvent.change(screen.getByTestId('suggestion-title-ar'), { target: { value: '' } });
  fireEvent.click(screen.getByTestId('suggestion-create'));
  expect(screen.getByRole('alert')).toHaveTextContent('Give the playlist a name in at least one language.');
  fireEvent.click(screen.getByTestId('suggestion-select-all'));
  expect(screen.getByTestId('suggestion-create')).toBeDisabled();
  expect(create).not.toHaveBeenCalled();
});

it('"Not now" dismisses with the revision; the set-aside list offers "Show again"', async () => {
  routes();
  render(<SuggestedPlaylists channelId="ch" />);
  const suggestion_dismiss = await screen.findByTestId('suggestion-dismiss');
  await act(async () => { fireEvent.click(suggestion_dismiss); });
  expect(request).toHaveBeenCalledWith('en', '/s1/dismiss', { channelId: 'ch', revision: 'r1' });
  expect(await screen.findByTestId('suggestions-empty')).toHaveTextContent('No suggestions yet');

  routes({ '?': { items: [{ ...summary, dismissed: true }], nextCursor: null, lastScannedAt: null, activeJob: null } });
  fireEvent.click(screen.getByTestId('suggestions-filter-dismissed'));
  const suggestion_restore = await screen.findByTestId('suggestion-restore');
  await act(async () => { fireEvent.click(suggestion_restore); });
  expect(request).toHaveBeenCalledWith('en', '/s1/restore', { channelId: 'ch' });
});

it('a stale revision shows the API message', async () => {
  routes({ '/s1/dismiss': new SuggestApiError('stale_revision', 'This suggestion changed. Look again.') });
  render(<SuggestedPlaylists channelId="ch" />);
  const suggestion_dismiss = await screen.findByTestId('suggestion-dismiss');
  await act(async () => { fireEvent.click(suggestion_dismiss); });
  expect(await screen.findByRole('alert')).toHaveTextContent('This suggestion changed. Look again.');
  expect(screen.getByTestId('suggestion-card')).toBeInTheDocument();
});

it('Find suggestions starts a search job', async () => {
  routes({ '/scans': { id: 'job1', status: 'queued', createdAt: 1, finishedAt: null, processed: 0, error: null } });
  render(<SuggestedPlaylists channelId="ch" />);
  await screen.findByTestId('suggestion-card');
  await act(async () => { fireEvent.click(screen.getByTestId('suggestions-find')); });
  expect(request).toHaveBeenCalledWith('en', '/scans', { channelId: 'ch' });
  expect(screen.getByTestId('suggestions-last-checked')).toHaveTextContent('Looking through your videos…');
  expect(screen.getByTestId('suggestions-find')).toBeDisabled();
});

it('switched off: the API message, and nothing to press', async () => {
  routes({ '?': new SuggestApiError('feature_off', 'Suggested playlists are turned off.') });
  render(<SuggestedPlaylists channelId="ch" />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Suggested playlists are turned off.');
  expect(screen.queryByTestId('suggestions-find')).not.toBeInTheDocument();
  expect(screen.queryByTestId('suggestions-last-checked')).not.toBeInTheDocument();
  expect(screen.queryByTestId('suggestions-filter-open')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
});

it('Arabic: Arabic copy, Arabic-Indic digits and the Arabic name first', async () => {
  mockLang = 'ar';
  routes();
  render(<SuggestedPlaylists channelId="ch" />);
  const card = await screen.findByTestId('suggestion-card');
  expect(screen.getByTestId('suggested-playlists')).toHaveAttribute('dir', 'rtl');
  expect(within(card).getByTestId('suggestion-kind')).toHaveTextContent('سلسلة');
  expect(within(card).getByTestId('suggestion-title')).toHaveTextContent('الدرس: الطهارة');
  const meta = within(card).getByTestId('suggestion-meta').textContent ?? '';
  expect(meta).toContain('٣');
  expect(meta).toContain('،');
  expect(meta).not.toMatch(/[0-9]/);
});

it('the banner counts open suggestions and links to them', async () => {
  routes();
  render(<SuggestedPlaylistsBanner channelId="ch" />);
  const banner = await screen.findByTestId('suggested-playlists-banner');
  await waitFor(() => expect(banner).toHaveTextContent('1 suggested playlist'));
  expect(within(banner).getByRole('link')).toHaveAttribute('href', '/en/studio/ch/playlists/suggested');
});

it('an older channel never searched still gets the entry: Find suggestions starts a search and shows it', async () => {
  routes({
    '?': { items: [], nextCursor: null, lastScannedAt: null, activeJob: null },
    '/scans': { id: 'job-1', status: 'queued', createdAt: '2026-12-15T10:00:00.000Z', finishedAt: null, processed: 0, error: null },
  });
  render(<SuggestedPlaylistsBanner channelId="ch" />);
  const banner = await screen.findByTestId('suggested-playlists-banner');
  await waitFor(() => expect(banner).toHaveTextContent('No suggested playlists yet'));
  expect(banner).toHaveTextContent('Not checked yet');
  expect(within(banner).getByTestId('suggested-playlists-open')).toHaveAttribute('href', '/en/studio/ch/playlists/suggested');
  await act(async () => { fireEvent.click(within(banner).getByTestId('suggested-playlists-find')); });
  expect(request).toHaveBeenCalledWith('en', '/scans', { channelId: 'ch' });
  expect(banner).toHaveAttribute('data-state', 'searching');
  expect(banner).toHaveTextContent('Looking through your videos…');
  expect(within(banner).getByTestId('suggested-playlists-find')).toBeDisabled();
});

it('the banner shows a search the visit started (Arabic)', async () => {
  mockLang = 'ar';
  routes({ '?': { items: [], nextCursor: null, lastScannedAt: null, activeJob: { id: 'j', status: 'running', createdAt: '2026-12-15T10:00:00.000Z', finishedAt: null, processed: 50, error: null } } });
  render(<SuggestedPlaylistsBanner channelId="ch" />);
  const banner = await screen.findByTestId('suggested-playlists-banner');
  await waitFor(() => expect(banner).toHaveTextContent('نبحث في مرئياتك…'));
  expect(within(banner).getByTestId('suggested-playlists-open')).toHaveAttribute('href', '/ar/studio/ch/playlists/suggested');
});

it('the draft puts each name in the field of its script: an Arabic-only series fills the Arabic name, never the English', async () => {
  const arabic: PlaylistSuggestion = {
    ...detail, title: 'أبجديات الثقافة ｜ النبي ﷺ في مكة', titleEn: null, titleAr: null,
  };
  routes({ '/s1?': arabic });
  render(<SuggestedPlaylists channelId="ch" />);
  fireEvent.click(await screen.findByTestId('suggestion-review-toggle'));
  expect(await screen.findByTestId('suggestion-title-ar')).toHaveValue('أبجديات الثقافة ｜ النبي ﷺ في مكة');
  expect(screen.getByTestId('suggestion-title-en')).toHaveValue('');
});

describe('SuggestedVideosRow', () => {
  const items: SuggestedVideo[] = [
    { video: member(4), reason: 'next_in_series', number: 4 },
    { video: member(9, { titleEn: null, title: 'Tafsir', number: null }), reason: 'related', number: null },
  ];
  function Harness({ onPick }: { onPick: (v: PickedVideo[]) => void }) {
    const [selected, setSelected] = useState<PickedVideo[]>([]);
    const items = useSuggestedVideos({ enabled: true, channelId: 'ch', playlistId: 'pl', selected });
    return <SuggestedVideosRow items={items} selected={selected} onChange={(n) => { setSelected(n); onPick(n); }} idPrefix="t" />;
  }

  it('asks for the playlist, shows why each is suggested and adds or removes one in a tap', async () => {
    request.mockResolvedValue({ items });
    const onPick = jest.fn();
    render(<Harness onPick={onPick} />);
    const rows = await screen.findAllByTestId('picker-suggested-video');
    expect(request.mock.calls[0][1]).toBe('/videos?channelId=ch&limit=12&playlistId=pl');
    expect(rows[0]).toHaveTextContent('Next in series · No. 4');
    expect(rows[1]).toHaveTextContent('Related');
    fireEvent.click(within(rows[0]).getByTestId('picker-suggested-add'));
    expect(onPick).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'v4', titleLocalized: { en: 'Lesson 4: Purification' } })]);
    expect(within(rows[0]).getByTestId('picker-suggested-add')).toBeChecked();
    expect(within(rows[0]).getByTestId('picker-suggested-add')).toHaveAccessibleName('Remove Lesson 4: Purification');
    fireEvent.click(within(rows[0]).getByTestId('picker-suggested-add'));
    expect(onPick).toHaveBeenLastCalledWith([]);
  });

  it('stays out when the API fails or has nothing', async () => {
    request.mockRejectedValue(new SuggestApiError('feature_off', 'off'));
    const { container } = render(<Harness onPick={jest.fn()} />);
    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
