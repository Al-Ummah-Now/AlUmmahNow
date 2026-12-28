/** @jest-environment jsdom */
/**
 * The subscribed channels at the top of the Subscriptions page. Only the network is faked: it answers as
 * GET /api/profile/subscriptions/menu does (apps/api-videos/test/subscription-activity.spec.ts).
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

let mockLang: 'en' | 'ar' = 'en';
let mockBlocked: string[] = [];
let mockOnAir: { id: string; channelId: string }[] = [];
const mockFeed = jest.fn();
const mockUser = { id: 'u1' };
jest.mock('@/lib/api/channels', () => ({ getSubscriptionFeed: () => mockFeed() }));
jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthToken: async () => 'token', clearClientAuthToken: jest.fn() }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), debug: jest.fn(), warn: jest.fn(), info: jest.fn() } }));
jest.mock('@/hooks/useOnAir', () => ({ useOnAir: () => ({ streams: mockOnAir, pending: false }) }));
jest.mock('@/components/live/LiveNowRow', () => ({ LiveNowRow: () => null }));
jest.mock('@/components/viewer-blocks/ViewerBlocksProvider', () => ({
  useViewerBlocks: () => ({ isChannelBlocked: (id: string) => mockBlocked.includes(id) }),
}));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/components/AuthProvider/authContext', () => ({ useAuth: () => ({ user: mockUser }) }));
jest.mock('@/components/help/HelpLink', () => ({ HelpLink: () => null }));
jest.mock('@/components/videoCard', () => ({ __esModule: true, default: ({ id }: { id: string }) => <span data-testid="video">{id}</span> }));
jest.mock('@/components/videoCard/rtl', () => ({ __esModule: true, default: ({ id }: { id: string }) => <span data-testid="video">{id}</span> }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang === 'ar' ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLang, isRTL: mockLang === 'ar', dir: mockLang === 'ar' ? 'rtl' : 'ltr',
  }),
}));

import { SubscribedAvatar } from '../SubscribedChannelRow';
import { SubscriptionFeed } from '../SubscriptionFeed';
import { resetSubscriptionMenu, subscriptionsChanged } from '@/lib/subscriptions/menu-store';
import { visitChannel } from '@/lib/subscriptions/visits';

interface Item { id: string; name: string; nameLocalized?: Record<string, string>; avatarUrl?: string; handle?: string; isLive: boolean; hasNew: boolean }
const item = (id: string, over: Partial<Item> = {}): Item => ({ id, name: `Channel ${id}`, nameLocalized: { ar: `قناة ${id}` }, handle: `h-${id}`, isLive: false, hasNew: false, ...over });

/** The server: its list in its order, and how many subscriptions there are in all */
let server: { list: Item[]; total: number; status: number };
let asked: string[] = [];
let intersect: (() => void) | null = null;

beforeEach(() => {
  mockLang = 'en';
  mockBlocked = [];
  mockOnAir = [];
  asked = [];
  intersect = null;
  server = { list: [item('live', { isLive: true }), item('fresh', { hasNew: true }), item('old')], total: 3, status: 200 };
  sessionStorage.clear();
  resetSubscriptionMenu();
  mockFeed.mockReset().mockResolvedValue({ success: true, cursor: null, total: 1, lastVisitAt: null, data: [{ id: 'v1' }] });
  global.fetch = jest.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (init?.method === 'POST') return { ok: true, status: 200, json: async () => ({ success: true }) };
    asked.push(url.pathname + url.search);
    if (server.status !== 200) return { ok: false, status: server.status, json: async () => ({ success: false, error: 'index_unavailable' }) };
    const page = Number(url.searchParams.get('page') ?? 1);
    const pageSize = Number(url.searchParams.get('pageSize') ?? 8);
    const data = server.list.slice((page - 1) * pageSize, page * pageSize);
    return { ok: true, status: 200, json: async () => ({ success: true, data, total: server.total, page, pageSize, hasMore: page * pageSize < server.list.length }) };
  }) as unknown as typeof fetch;
  global.IntersectionObserver = class {
    // Links watch the window; the row's own watches the row
    constructor(private callback: IntersectionObserverCallback, private options?: IntersectionObserverInit) {}
    observe() {
      if (!this.options?.root) return;
      intersect = () => this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    disconnect() { if (this.options?.root) intersect = null; }
    unobserve() {}
    takeRecords() { return []; }
  } as unknown as typeof IntersectionObserver;
});

const row = () => screen.findByTestId('subscription-channels');
const tiles = () => screen.queryAllByTestId('subscription-channel').map((e) => e.getAttribute('data-channel-id'));

it('shows the channels in the server order, live and new marked and said', async () => {
  render(<SubscriptionFeed />);
  await waitFor(() => expect(tiles()).toEqual(['live', 'fresh', 'old']));
  const [live, fresh, old] = screen.getAllByTestId('subscription-channel');
  expect(live).toHaveAccessibleName('Channel live, live now');
  expect(within(live).getByText('Live')).toBeInTheDocument();
  expect(fresh).toHaveAccessibleName('Channel fresh, new videos');
  expect(fresh.querySelector('.sub-dot')).not.toBeNull();
  expect(old).toHaveAccessibleName('Channel old');
  expect(old.querySelector('.sub-dot, .sub-live')).toBeNull();
  expect(live).toHaveAttribute('href', '/en/@h-live');
  // Above the videos
  expect(Boolean((await row()).compareDocumentPosition(screen.getByTestId('video')) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
});

it('the heading says how many, and it and the last item open All subscriptions', async () => {
  server.total = 42;
  render(<SubscriptionFeed />);
  await waitFor(() => expect(tiles()).toHaveLength(3));
  expect(screen.getByTestId('subscription-channels-count')).toHaveTextContent('42 channels');
  const heading = within(await row()).getByRole('heading', { level: 2, name: 'Your channels' });
  expect(within(heading).getByRole('link')).toHaveAttribute('href', '/en/subscriptions/manage');
  const last = screen.getByTestId('subscription-channels-all');
  expect(last).toHaveTextContent('All subscriptions');
  expect(last).toHaveAttribute('href', '/en/subscriptions/manage');
  expect(last.closest('li')).toBe(last.closest('ul')!.lastElementChild);
});

it('Arabic: names, count and words in Arabic', async () => {
  mockLang = 'ar';
  server.total = 42;
  render(<SubscriptionFeed />);
  await waitFor(() => expect(tiles()).toHaveLength(3));
  expect(screen.getAllByTestId('subscription-channel')[0]).toHaveAccessibleName('قناة live، مباشر الآن');
  expect(screen.getByTestId('subscription-channels-count')).toHaveTextContent('٤٢ قناة');
});

it('many channels: the next page is read when the end comes near, none shown twice, until the last', async () => {
  server.list = Array.from({ length: 65 }, (_, i) => item(`c${i}`));
  server.total = 65;
  render(<SubscriptionFeed />);
  await waitFor(() => expect(tiles()).toHaveLength(30));
  // One went live meanwhile: the pages move by one
  server.list = [item('c40', { isLive: true }), ...server.list.filter((c) => c.id !== 'c40')];
  act(() => intersect!());
  await waitFor(() => expect(tiles()).toHaveLength(59));
  act(() => intersect!());
  await waitFor(() => expect(tiles()).toHaveLength(64));
  expect(new Set(tiles()).size).toBe(64);
  expect(intersect).toBeNull();
  expect(asked).toEqual([1, 2, 3].map((page) => `/api/profile/subscriptions/menu?page=${page}&pageSize=30`));
});

it('a later page that fails keeps the row, with Try again before All subscriptions', async () => {
  server.list = Array.from({ length: 40 }, (_, i) => item(`c${i}`));
  render(<SubscriptionFeed />);
  await waitFor(() => expect(tiles()).toHaveLength(30));
  server.status = 503;
  act(() => intersect!());
  const again = await screen.findByTestId('subscription-channels-more-retry');
  expect(tiles()).toHaveLength(30);
  expect(screen.getByTestId('subscription-channels-all')).toBeInTheDocument();
  server.status = 200;
  fireEvent.click(again);
  await waitFor(() => expect(tiles()).toHaveLength(40));
});

it('a failed load says so and is tried again; the videos are there meanwhile', async () => {
  server.status = 503;
  render(<SubscriptionFeed />);
  const alert = await within(await row()).findByRole('alert');
  expect(alert).toHaveTextContent('Your channels could not be loaded.');
  expect(await screen.findByTestId('video')).toBeInTheDocument();
  server.status = 200;
  fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(tiles()).toHaveLength(3));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('loading has its own place and does not hold up the videos', async () => {
  const answer = global.fetch;
  global.fetch = jest.fn(() => new Promise(() => {})) as unknown as typeof fetch;
  render(<SubscriptionFeed />);
  expect(await screen.findByTestId('video')).toBeInTheDocument();
  expect(within(await row()).getByTestId('subscription-channels-loading')).toBeInTheDocument();
  global.fetch = answer;
});

it('no subscriptions: no row, and the page says so', async () => {
  server = { list: [], total: 0, status: 200 };
  mockFeed.mockResolvedValue({ success: true, cursor: null, total: 0, data: [] });
  render(<SubscriptionFeed />);
  expect(await screen.findByTestId('feed-empty')).toHaveTextContent('You are not subscribed to any channel yet');
  expect(screen.queryByTestId('subscription-channels')).not.toBeInTheDocument();
});

it('subscriptions without videos: the row, and never "not subscribed"', async () => {
  mockFeed.mockResolvedValue({ success: true, cursor: null, total: 0, data: [] });
  render(<SubscriptionFeed />);
  const empty = await screen.findByTestId('feed-empty');
  expect(empty).toHaveTextContent('No videos from your channels yet');
  expect(empty).not.toHaveTextContent(/not subscribed|Subscribe to channels/);
  expect(tiles()).toHaveLength(3);
});

it('no videos and the channels unknown: says neither', async () => {
  server.status = 503;
  mockFeed.mockResolvedValue({ success: true, cursor: null, total: 0, data: [] });
  render(<SubscriptionFeed />);
  const empty = await screen.findByTestId('feed-empty');
  expect(empty).toHaveTextContent('No videos in your feed');
  expect(empty).not.toHaveTextContent(/not subscribed|from your channels/);
});

it('only channels that cannot be shown: the count and the way to All subscriptions', async () => {
  server = { list: [], total: 2, status: 200 };
  render(<SubscriptionFeed />);
  expect(await screen.findByTestId('subscription-channels-count')).toHaveTextContent('2 channels');
  expect(screen.getByTestId('subscription-channels-all')).toBeInTheDocument();
});

it('a blocked channel is hidden at once', async () => {
  const { rerender } = render(<SubscriptionFeed />);
  await waitFor(() => expect(tiles()).toHaveLength(3));
  mockBlocked = ['fresh'];
  rerender(<SubscriptionFeed className="x" />);
  expect(tiles()).toEqual(['live', 'old']);
});

it('unsubscribing takes the channel out before the answer; subscribing brings the new one', async () => {
  render(<SubscriptionFeed />);
  await waitFor(() => expect(tiles()).toHaveLength(3));
  server.list = [server.list[0], server.list[2]];
  server.total = 2;
  act(() => subscriptionsChanged('fresh'));
  expect(tiles()).toEqual(['live', 'old']);
  expect(screen.getByTestId('subscription-channels-count')).toHaveTextContent('2 channels');
  await waitFor(() => expect(asked).toHaveLength(2));
  server.list = [...server.list, item('added')];
  server.total = 3;
  act(() => subscriptionsChanged());
  await waitFor(() => expect(tiles()).toEqual(['live', 'old', 'added']));
});

it('an answer read before a change does not bring an unsubscribed channel back', async () => {
  const before = { ok: true, status: 200, json: async () => ({ success: true, data: [item('gone'), item('old')], total: 2, page: 1, pageSize: 30, hasMore: false }) };
  let answer!: (value: unknown) => void;
  const real = global.fetch;
  global.fetch = jest.fn((input: string, init?: RequestInit) => (init?.method === 'POST' ? real(input, init) : new Promise((resolve) => { answer = resolve; }))) as unknown as typeof fetch;
  render(<SubscriptionFeed />);
  await waitFor(() => expect(answer).toBeDefined());
  global.fetch = real;
  server.list = [item('old')];
  server.total = 1;
  act(() => subscriptionsChanged('gone'));
  await act(async () => answer(before));
  await waitFor(() => expect(tiles()).toEqual(['old']));
});

it('opening a channel takes its dot away, also when it was visited shortly before', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() - 5 * 60_000);
  await visitChannel('u1', 'fresh');
  clock.mockRestore();
  render(<SubscriptionFeed />);
  // Published after that visit
  await waitFor(() => expect(screen.getAllByTestId('subscription-channel')[1].querySelector('.sub-dot')).not.toBeNull());
  (global.fetch as jest.Mock).mockClear();
  await act(() => visitChannel('u1', 'fresh'));
  expect(screen.getAllByTestId('subscription-channel')[1].querySelector('.sub-dot')).toBeNull();
  expect((global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it('reads the row again when a channel goes live, on Refresh, and after a minute away', async () => {
  const { rerender } = render(<SubscriptionFeed />);
  await waitFor(() => expect(tiles()).toHaveLength(3));
  expect(asked).toHaveLength(1);
  mockOnAir = [{ id: 's1', channelId: 'old' }];
  rerender(<SubscriptionFeed className="x" />);
  await waitFor(() => expect(asked).toHaveLength(2));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(asked).toHaveLength(3));
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(asked).toHaveLength(3);
  const later = Date.now() + 61_000;
  const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  await waitFor(() => expect(asked).toHaveLength(4));
  clock.mockRestore();
});

it('an older server (eight, no pages): those, and All subscriptions', async () => {
  const answer = { success: true, data: Array.from({ length: 8 }, (_, i) => item(`c${i}`)), total: 20 };
  global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => answer })) as unknown as typeof fetch;
  render(<SubscriptionFeed />);
  await waitFor(() => expect(tiles()).toHaveLength(8));
  expect(intersect).toBeNull();
  expect(screen.getByTestId('subscription-channels-all')).toBeInTheDocument();
});

it('a picture that cannot be loaded gives way to the first letter', () => {
  const { rerender } = render(<SubscribedAvatar avatarUrl="/gone.png" name="Quran Daily" size={56} />);
  const avatar = screen.getByTestId('subscription-avatar');
  fireEvent.error(avatar.querySelector('img')!);
  expect(avatar.querySelector('img')).toBeNull();
  expect(avatar).toHaveTextContent('Q');
  // A new picture is tried
  rerender(<SubscribedAvatar avatarUrl="/new.png" name="Quran Daily" size={56} />);
  expect(avatar.querySelector('img')).not.toBeNull();
});
