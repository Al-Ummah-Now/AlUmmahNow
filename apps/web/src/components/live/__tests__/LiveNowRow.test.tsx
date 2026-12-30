/**
 * Who is live on Home, in search and in the subscriptions feed: a row of the live cards, in the page's language,
 * nothing when no one is, never a private stream or a blocked channel, asked again while the page is open.
 */
import React from 'react';
import { act, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { HomeLiveNow } from '../LiveNowRow';
import { ON_AIR_POLL_MS, onAirPath, parseOnAir, type OnAirStream } from '@/lib/live/on-air';
import { useOnAir } from '@/hooks/useOnAir';

const mockLang = { lang: 'en' as 'en' | 'ar' };
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => {
    const ar = mockLang.lang === 'ar';
    return {
      t: ar ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
      lang: mockLang.lang,
      locale: mockLang.lang,
      isRTL: ar,
    };
  },
}));
const mockPush = jest.fn();
jest.mock('next/navigation', () => ({ ...jest.requireActual('next/navigation'), useRouter: () => ({ push: mockPush }) }));
const mockToken = jest.fn();
jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthInfo: (...a: unknown[]) => mockToken(...a) }));
const mockBlocked = new Set<string>();
jest.mock('@/components/viewer-blocks/ViewerBlocksProvider', () => ({
  useViewerBlocks: () => ({ filter: <T,>(items: T[], of: (item: T) => { channelId?: string }) => items.filter((i) => !mockBlocked.has(of(i).channelId ?? '')) }),
}));

const stream = (id: string, over: object = {}) => ({ id, title: `Lesson ${id}`, channelId: `c-${id}`, channelName: 'Masjid', channelNameLocalized: { ar: 'المسجد' }, status: 'live', currentViewers: 0, ...over }) as OnAirStream;
const answer = (streams: object[], status = 200) => ({ ok: status < 400, status, json: async () => ({ success: true, result: { data: streams, cursor: '' } }) });
const mockFetch = jest.fn();
let client: QueryClient;
const show = (ui: React.ReactElement) => render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);

beforeEach(() => {
  jest.useFakeTimers();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mockLang.lang = 'en';
  mockBlocked.clear();
  mockPush.mockReset();
  mockFetch.mockReset();
  mockToken.mockReset().mockResolvedValue({ accessToken: 'token' });
  global.fetch = mockFetch as never;
});
afterEach(() => {
  client.clear();
  jest.useRealTimers();
});

describe('Home: Live now', () => {
  it('is there from the server\'s answer, named, with its channel and View all; a card opens the stream', () => {
    show(<HomeLiveNow initial={[stream('a'), stream('b', { currentViewers: 7 })]} />);
    const row = screen.getByRole('region', { name: 'Live now' });
    expect(within(row).getByRole('link', { name: 'View all: Live now' }).getAttribute('href')).toBe('/en/live');
    expect(within(row).getAllByText('Masjid')).toHaveLength(2);
    const [first, second] = within(row).getAllByRole('listitem');
    // Nobody watching yet: no number at all
    expect(first.textContent).not.toMatch(/\b0\b/);
    expect(second.textContent).toContain('7');
    act(() => within(first).getByRole('button').click());
    expect(mockPush).toHaveBeenCalledWith('/en/live/a');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('is in Arabic on an Arabic page, the channel too', () => {
    mockLang.lang = 'ar';
    show(<HomeLiveNow initial={[stream('a', { titleLocalized: { ar: 'درس' } })]} />);
    const row = screen.getByRole('region', { name: 'مباشر الآن' });
    expect(within(row).getByText('المسجد')).toBeTruthy();
    expect(within(row).getByText('درس')).toBeTruthy();
    expect(within(row).getByRole('link').getAttribute('href')).toBe('/ar/live');
  });

  it('draws nothing when no one is live, comes when a stream starts and goes when it ends', async () => {
    show(<HomeLiveNow initial={[]} />);
    expect(screen.queryByTestId('home-live-now')).toBeNull();
    mockFetch.mockResolvedValue(answer([stream('a')]));
    await act(() => jest.advanceTimersByTimeAsync(ON_AIR_POLL_MS + 100));
    expect(screen.getByText('Lesson a')).toBeTruthy();
    mockFetch.mockResolvedValue(answer([]));
    await act(() => jest.advanceTimersByTimeAsync(ON_AIR_POLL_MS + 100));
    expect(screen.queryByTestId('home-live-now')).toBeNull();
  });

  it('asks as a visitor even when signed in, and shows no private stream or blocked channel', async () => {
    mockBlocked.add('c-blocked');
    mockFetch.mockResolvedValue(answer([stream('a'), stream('blocked'), stream('mine', { isPrivate: true })]));
    show(<HomeLiveNow />);
    await act(() => jest.advanceTimersByTimeAsync(0));
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(mockToken).not.toHaveBeenCalled();
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/live-streams?status=live&limit=12');
    expect(init.headers.Authorization).toBeUndefined();
  });

  it('keeps what it shows when a read fails', async () => {
    show(<HomeLiveNow initial={[stream('a')]} />);
    mockFetch.mockResolvedValue(answer([], 503));
    await act(() => jest.advanceTimersByTimeAsync(ON_AIR_POLL_MS + 100));
    expect(screen.getByText('Lesson a')).toBeTruthy();
  });

  it('asks at once when the server had to leave a picture out', async () => {
    mockFetch.mockResolvedValue(answer([stream('a')]));
    show(<HomeLiveNow initial={[stream('a')]} initialPartial />);
    await act(() => jest.advanceTimersByTimeAsync(0));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('what a row asks for', () => {
  it('the member\'s subscriptions with their session, and nothing while switched off', async () => {
    mockFetch.mockResolvedValue(answer([stream('a')]));
    const Probe = ({ on }: { on: boolean }) => <p>{useOnAir({ subscribed: true }, { enabled: on, userId: 'u' }).streams.map((s) => s.id).join()}</p>;
    const { rerender } = show(<Probe on={false} />);
    await act(() => jest.advanceTimersByTimeAsync(ON_AIR_POLL_MS + 100));
    expect(mockFetch).not.toHaveBeenCalled();
    rerender(<QueryClientProvider client={client}><Probe on /></QueryClientProvider>);
    await act(() => jest.advanceTimersByTimeAsync(0));
    expect(screen.getByText('a')).toBeTruthy();
    expect(mockFetch.mock.calls[0][0]).toContain('subscribed=true');
    expect(mockFetch.mock.calls[0][1].headers.Authorization).toBe('Bearer token');
  });

  it('builds the address, and reads only an answer that is one', () => {
    expect(onAirPath({ q: 'fajr & isha', channelId: 'c1' })).toBe('/api/live-streams?status=live&limit=12&q=fajr+%26+isha&channelId=c1');
    expect(parseOnAir({ success: false })).toBeNull();
    // Only what the card needs goes into the page
    expect(Object.keys(parseOnAir({ result: { data: [stream('a', { userId: 'u', description: 'long' })] } })![0])).not.toContain('userId');
  });
});
