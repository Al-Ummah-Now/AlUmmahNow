/**
 * The channel page while the channel is live: the live-now card on Home, the Live tab and its list.
 * The API's answers have the shape of GET /api/channels/{id}/live (a video's fields and `liveStream`).
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ChannelTabContent } from '../ChannelTabContent';
import { ChannelTabBar } from '..';
import { CHANNEL_LIVE_POLL_MS } from '@/hooks/useChannelLiveNow';
import { getChannelTabConfig } from '@/lib/api/channel-tabs';
import { getChannelLiveStreams } from '@/lib/api/channels';
import { listChannelSectionsPopulated } from '@/lib/api/channel-sections';
import type { PopulatedChannelSection } from '@/components/ChannelSections/sectionData';

const push = jest.fn();
let tab: string | null = null;
let lang: 'en' | 'ar' = 'en';
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: jest.fn() }),
  usePathname: () => '/en/channels/c1',
  useSearchParams: () => new URLSearchParams(tab ? { tab } : {}),
}));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => {
    const { EN_TRANSLATIONS } = jest.requireActual('@/lib/i18n/translations/en');
    const { AR_TRANSLATIONS } = jest.requireActual('@/lib/i18n/translations/ar');
    return { t: lang === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS, lang, locale: lang, dir: lang === 'ar' ? 'rtl' : 'ltr', isRTL: lang === 'ar' };
  },
}));
jest.mock('@/hooks/useMultiAccount', () => ({ useOptionalMultiAccount: () => null }));
let mockUser: { id: string } | null = null;
jest.mock('@/components/AuthProvider/authContext', () => ({ useAuth: () => ({ user: mockUser }), useOptionalAuth: () => ({ user: mockUser }) }));
jest.mock('@/components/videoCard', () => ({ __esModule: true, default: () => null }));
jest.mock('../CommunityTabContent', () => ({ CommunityTabContent: () => null }));
jest.mock('../AboutTabContent', () => ({ AboutTabContent: () => null }));
jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthInfo: jest.fn(async () => ({ accessToken: null })) }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/api/channel-tabs', () => ({ getChannelTabConfig: jest.fn() }));
jest.mock('@/lib/api/channels', () => ({ getChannelLiveStreams: jest.fn(), getChannelVideos: jest.fn(async () => ({ data: [] })), getChannelShorts: jest.fn(async () => ({ data: [] })), getChannelPlaylists: jest.fn(async () => ({ data: [] })) }));
jest.mock('@/lib/api/channel-sections', () => ({ listChannelSectionsPopulated: jest.fn() }));
jest.mock('@/components/events/ChannelUpcomingEvents', () => ({ ChannelUpcomingEvents: ({ hideLive }: { hideLive?: boolean }) => <i data-testid="strip" data-hide-live={String(!!hideLive)} /> }));
jest.mock('../TabManageLink', () => ({ TabManageLink: () => null }));
jest.mock('../ChannelSearch', () => ({ ChannelSearch: () => null }));
jest.mock('@/components/ui/PriorityStrip', () => ({ PriorityStrip: ({ items, renderItem }: { items: unknown[]; renderItem: (i: unknown) => React.ReactNode }) => <div>{items.map(renderItem)}</div> }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

const item = (id: string, status: 'live' | 'scheduled' | 'ended', over: Record<string, unknown> = {}) => ({
  id, title: `Title ${id}`, titleLocalized: { ar: `عنوان ${id}` }, userId: 'u1', channelId: 'c1', channelName: 'Channel', isPublic: true, isLive: true, isShort: false,
  views: 0, tags: [], dateCreated: '2026-12-01T00:00:00.000Z', dateModified: '2026-12-01T00:00:00.000Z',
  liveStream: { status, kind: 'live', currentViewers: 0, actualStartTime: status === 'scheduled' ? undefined : '2026-12-01T10:00:00.000Z', scheduledStartTime: status === 'scheduled' ? '2099-01-01T10:00:00.000Z' : undefined, actualEndTime: status === 'ended' ? '2026-12-01T11:00:00.000Z' : undefined },
  ...over,
});
const liveSection = (...streams: Array<[string, string]>) => ({
  id: 's-live', channelId: 'c1', type: 'live_streams', title: 'Our streams', position: 0, visible: true,
  populatedContent: { streams: streams.map(([id, status]) => ({ id, title: `Title ${id}`, channelId: 'c1', status })) },
}) as unknown as PopulatedChannelSection;

let onAir: ReturnType<typeof item>[] = [];
let fails = false;
const fetchMock = jest.fn(async (url: string) => ({ ok: !fails, status: fails ? 503 : 200, json: async () => ({ data: onAir, cursor: '', url }) }));
const tabs = ['home', 'videos', 'live'].map((id, position) => ({ id, name: id, visible: true, position }));

function open(props: Partial<React.ComponentProps<typeof ChannelTabContent>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ChannelTabBar channelId="c1" />
      <ChannelTabContent channelId="c1" {...props} />
    </QueryClientProvider>,
  );
}
const flush = () => act(async () => { await jest.advanceTimersByTimeAsync(50); });
const nextPoll = () => act(async () => { await jest.advanceTimersByTimeAsync(CHANNEL_LIVE_POLL_MS + 50); });

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  tab = null;
  mockUser = null;
  lang = 'en';
  onAir = [];
  fails = false;
  global.fetch = fetchMock as never;
  (listChannelSectionsPopulated as jest.Mock).mockResolvedValue([]);
  // As the server: the Live count follows what the tab lists
  (getChannelTabConfig as jest.Mock).mockImplementation(async () => ({ channelId: 'c1', tabs, defaultTab: 'home', counts: { videos: 1, live: onAir.length } }));
  (getChannelLiveStreams as jest.Mock).mockImplementation(async () => ({ data: onAir, cursor: '' }));
});
afterEach(() => jest.useRealTimers());

it('shows nothing about live while nobody is live', async () => {
  open();
  await flush();
  expect(screen.queryByTestId('channel-live-now')).toBeNull();
  expect(screen.queryByTestId('tab-live')).toBeNull();
});

it('brings the card and the tab within one poll of a start, and takes both away within one of the end', async () => {
  open();
  await flush();
  onAir = [item('s1', 'live')];
  await nextPoll();
  const card = screen.getByTestId('channel-live-now');
  expect(within(card).getByRole('heading', { name: 'Live now' })).toBeInTheDocument();
  expect(screen.getByTestId('tab-live')).toBeInTheDocument();
  fireEvent.click(within(card).getByRole('button', { name: /Title s1/ }));
  expect(push).toHaveBeenCalledWith('/en/live/s1');

  onAir = [];
  await nextPoll();
  expect(screen.queryByTestId('channel-live-now')).toBeNull();
  expect(screen.queryByTestId('tab-live')).toBeNull();
});

it('asks one time per poll for the whole page, as a visitor, for streams on air only', async () => {
  open();
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledWith('https://api.test/api/channels/c1/live?active=true&limit=24', expect.objectContaining({ headers: {} }));
});

it('a recording of another channel stands under that channel’s name, in the page’s language', async () => {
  tab = 'live';
  onAir = [item('own', 'ended'), item('other', 'ended', { channelId: 'c2', channelName: 'Other channel', channelNameLocalized: { en: 'Other channel', ar: 'قناة أخرى' } })];
  for (const [language, name] of [['en', 'Other channel'], ['ar', 'قناة أخرى']] as const) {
    lang = language;
    const { unmount } = open();
    await flush();
    expect(within(screen.getByTestId('channel-live-grid')).getByText(name)).toBeInTheDocument();
    expect(within(screen.getByTestId('channel-live-grid')).queryByText('Channel')).toBeNull();
    unmount();
  }
});

it('has the card in the server-rendered page, before any request', () => {
  open({ initial: { tab: 'home', sections: [], liveNow: [{ id: 's1', title: 'From the server', channelId: 'c1', status: 'live' }] } });
  expect(screen.getByTestId('channel-live-now')).toHaveTextContent('From the server');
});

it('does not show a stream twice, and drops one that is over from the older sections', async () => {
  onAir = [item('s1', 'live')];
  open({ initial: { tab: 'home', sections: [liveSection(['s1', 'live'], ['gone', 'live'], ['next', 'scheduled'])] } });
  // Until it is known who is live the sections stay as they came
  expect(screen.getByTestId('channel-section-live_streams')).toHaveTextContent('Title s1');
  await flush();
  expect(screen.getAllByText('Title s1')).toHaveLength(1);
  const section = screen.getByTestId('channel-section-live_streams');
  expect(section).toHaveTextContent('Title next');
  expect(section).not.toHaveTextContent('Title gone');
  expect(screen.getByTestId('strip')).toHaveAttribute('data-hide-live', 'true');
});

it('keeps the sections when who is live cannot be read', async () => {
  fails = true;
  open({ initial: { tab: 'home', sections: [liveSection(['s1', 'live'])] } });
  await flush();
  expect(screen.getByTestId('channel-section-live_streams')).toHaveTextContent('Title s1');
  expect(screen.getByTestId('strip')).toHaveAttribute('data-hide-live', 'false');
});

it.each([
  ['en', 'Private', 'Visitors can’t see it.'],
  ['ar', 'خاص', 'لا يراه الزوّار.'],
] as const)('shows the team its private stream on Home, marked as such (%s)', async (l, mark, note) => {
  lang = l;
  onAir = [item('mine', 'live', { isPublic: false }), item('open', 'live')];
  open();
  await flush();
  const card = screen.getByTestId('channel-live-now');
  const [mine, everyones] = within(card).getAllByRole('button');
  expect(within(mine!).getByTestId('live-private-mark')).toHaveTextContent(mark);
  expect(mine).toHaveTextContent(note);
  // The one everybody sees says nothing of it
  expect(within(everyones!).queryByTestId('live-team-note')).toBeNull();
  expect(screen.getByTestId('tab-live')).toBeInTheDocument();
});

it('leaves nothing of a private stream on the page for the next account', async () => {
  mockUser = { id: 'owner' };
  onAir = [item('mine', 'live', { isPublic: false })];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // A new element each time: React skips one it has already drawn
  const page = () => <QueryClientProvider client={client}><ChannelTabContent channelId="c1" /></QueryClientProvider>;
  const { rerender } = render(page());
  await flush();
  expect(screen.getByTestId('channel-live-now')).toBeInTheDocument();
  mockUser = { id: 'other' };
  onAir = [];
  rerender(page());
  expect(screen.queryByTestId('channel-live-now')).toBeNull();
});

it('reads the Live tab and the tab bar again for the next account, and drops an answer for the last one', async () => {
  tab = 'live';
  mockUser = { id: 'owner' };
  let late: (page: unknown) => void = () => undefined;
  const waiting = item('mine', 'scheduled', { isPublic: false });
  (getChannelLiveStreams as jest.Mock)
    .mockResolvedValueOnce({ data: [waiting], cursor: 'more' })
    .mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }))
    .mockResolvedValue({ data: [], cursor: '' });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = () => <QueryClientProvider client={client}><ChannelTabBar channelId="c1" /><ChannelTabContent channelId="c1" /></QueryClientProvider>;
  const { rerender } = render(page());
  await flush();
  expect(screen.getByTestId('channel-live-grid')).toHaveTextContent('Title mine');
  fireEvent.click(within(screen.getByTestId('tabpanel-live')).getByRole('button', { name: /more/i }));
  expect(getChannelLiveStreams).toHaveBeenCalledTimes(2);
  const reads = (getChannelTabConfig as jest.Mock).mock.calls.length;
  mockUser = { id: 'other' };
  rerender(page());
  // Asked for the last account, answered after the switch
  late({ data: [item('mine-too', 'scheduled', { isPublic: false })], cursor: '' });
  await flush();
  expect(screen.getByTestId('tabpanel-live')).not.toHaveTextContent('Title mine');
  expect((getChannelTabConfig as jest.Mock).mock.calls.length).toBe(reads + 1);
});

it.each([
  ['en', 'Not started', 'No recording, so visitors don’t see it.'],
  ['ar', 'لم يبدأ', 'بلا تسجيل، فلا يراه الزوّار.'],
] as const)('says on the Live tab which streams did not start, and which left no recording (%s)', async (l, notStarted, noRecording) => {
  tab = 'live';
  lang = l;
  const waiting = item('a', 'scheduled');
  const over = item('b', 'ended');
  (getChannelLiveStreams as jest.Mock).mockResolvedValue({
    data: [
      { ...waiting, liveStream: { ...waiting.liveStream, scheduledStartTime: undefined, notStarted: true } },
      { ...over, liveStream: { ...over.liveStream, noRecording: true } },
      item('c', 'scheduled'),
    ],
    cursor: '',
  });
  open();
  await flush();
  const [a, b, c] = within(screen.getByTestId('channel-live-grid')).getAllByRole('button');
  expect(within(a!).getByRole('status')).toHaveTextContent(notStarted);
  expect(within(a!).getByTestId('live-team-note')).toBeInTheDocument();
  expect(b).toHaveTextContent(noRecording);
  expect(within(c!).getByRole('status')).not.toHaveTextContent(notStarted);
  expect(within(c!).queryByTestId('live-team-note')).toBeNull();
});

it.each(['en', 'ar'] as const)('lists the streams as live cards in the server order, in the page language (%s)', async (l) => {
  tab = 'live';
  lang = l;
  (getChannelLiveStreams as jest.Mock).mockResolvedValue({ data: [item('a', 'live'), item('b', 'scheduled'), item('c', 'ended')], cursor: '' });
  open();
  await flush();
  const cards = within(screen.getByTestId('channel-live-grid')).getAllByRole('button');
  expect(cards.map((c) => c.textContent?.match(l === 'ar' ? /عنوان [abc]/ : /Title [abc]/)?.[0])).toEqual(['a', 'b', 'c'].map((id) => (l === 'ar' ? `عنوان ${id}` : `Title ${id}`)));
  fireEvent.click(cards[2]!);
  expect(push).toHaveBeenCalledWith(`/${l}/live/c`);
});

it('reads the Live tab again when a stream starts, and says when there is nothing', async () => {
  tab = 'live';
  open();
  await flush();
  expect(screen.getByTestId('tabpanel-live')).toHaveTextContent('No one is live right now.');
  onAir = [item('s1', 'live')];
  await nextPoll();
  await waitFor(() => expect(screen.getByTestId('channel-live-grid')).toHaveTextContent('Title s1'));
});
