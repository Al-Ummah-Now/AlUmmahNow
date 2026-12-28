/** The watch page's channels of a video with collaborators (AUN-958, R11, R12, R28). */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CreditChannel } from '@/lib/collaborations/credit';
import { WatchCredit } from '../WatchCredit';

type Account = { user: { id: string; channels?: { id: string }[] } | null; loading: boolean };
let mockAccount: Account = { user: null, loading: false };
let mockBlocked: string[] = [];
let mockLang = 'en';
jest.mock('@/hooks/useMultiAccount', () => ({ useMultiAccount: () => mockAccount }));
jest.mock('@/components/viewer-blocks/ViewerBlocksProvider', () => ({ useViewerBlocks: () => ({ isChannelBlocked: (id: string) => mockBlocked.includes(id) }) }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ lang: mockLang, isRTL: mockLang === 'ar', dir: 'ltr', t: mockLang === 'ar' ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS }),
}));
jest.mock('next/navigation', () => ({ usePathname: () => '/en/video' }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/auth/client-token', () => ({ getClientAuthHeaders: async () => ({ Authorization: 'Bearer t' }) }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

const owner: CreditChannel = { id: 'a', name: 'Noor', handle: 'noor' };
const guest = (id: string, isSubscribed?: boolean): CreditChannel => ({ id, name: `Guest ${id}`, handle: id, subscriberCount: 5, isSubscribed });
/** The channels the account subscribes to, as the status address answers */
let follows: Set<string>;
const asked: string[] = [];
const menu = () => screen.queryByTestId('watch-subscribe-menu');

beforeEach(() => {
  follows = new Set();
  asked.length = 0;
  mockAccount = { user: { id: 'u1' }, loading: false };
  mockBlocked = [];
  mockLang = 'en';
  window.history.replaceState({}, '', '/en/video?vid=v1');
  global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const id = /channels\/([^/]+)\//.exec(url)![1];
    asked.push(`${init?.method ?? 'GET'} ${id}`);
    if (init?.method === 'POST') follows.add(id);
    if (init?.method === 'DELETE') follows.delete(id);
    return { ok: true, json: async () => ({ success: true, result: { channelId: id, isSubscribed: follows.has(id), subscriberCount: 7 } }) };
  }) as never;
});

describe('the channels of a video with collaborators', () => {
  it('says Subscribed on its own only when the viewer subscribes to every channel, and asks only what the page does not know', async () => {
    follows = new Set(['a', 'b']);
    render(<WatchCredit channels={[owner, guest('b', true)]} />);
    await waitFor(() => expect(menu()).toHaveTextContent('Subscribed'));
    expect(asked).toEqual(['GET a']);
  });

  it('one or some is not enough', async () => {
    follows = new Set(['a']);
    render(<WatchCredit channels={[owner, guest('b', false)]} />);
    await waitFor(() => expect(asked).toEqual(['GET a']));
    await act(async () => {});
    expect(menu()).toHaveTextContent(/^Subscribe$/);
  });

  it('another account asks again: the page was read with the first one', async () => {
    follows = new Set(['a', 'b']);
    const channels = [owner, guest('b', true)];
    const { rerender } = render(<WatchCredit channels={channels} />);
    await waitFor(() => expect(menu()).toHaveTextContent('Subscribed'));
    follows = new Set();
    mockAccount = { user: { id: 'u2' }, loading: false };
    rerender(<WatchCredit channels={channels} />);
    expect(menu()).toHaveTextContent(/^Subscribe$/);
    await waitFor(() => expect(asked).toEqual(['GET a', 'GET a', 'GET b']));
  });

  it('the viewer’s own channel does not count; with nothing left to subscribe to there is no button', async () => {
    mockAccount = { user: { id: 'u1', channels: [{ id: 'a' }] }, loading: false };
    const { unmount } = render(<WatchCredit channels={[owner, guest('b', true)]} />);
    expect(menu()).toHaveTextContent('Subscribed');
    unmount();
    mockBlocked = ['b'];
    render(<WatchCredit channels={[owner, guest('b', true)]} />);
    expect(menu()).toBeNull();
    expect(screen.getByTestId('watch-credit')).toBeInTheDocument();
    expect(asked).toEqual([]);
  });

  it('the sheet has a Subscribe for each channel, and the page’s button follows it', async () => {
    render(<WatchCredit channels={[owner, guest('b', false)]} />);
    fireEvent.click(menu()!);
    const rows = await screen.findAllByTestId('collab-channel');
    expect(rows.map((row) => within(row).getByRole('link').getAttribute('href'))).toEqual(['/en/@noor', '/en/@b']);
    for (const row of rows) {
      const button = within(row).getByTestId('collab-subscribe');
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      await waitFor(() => expect(button).toHaveAttribute('aria-pressed', 'true'));
    }
    expect([...follows]).toEqual(['a', 'b']);
    await waitFor(() => expect(menu()).toHaveTextContent('Subscribed'));
  });

  it('signed out: each Subscribe starts sign-in and comes back to this video; nothing is asked before the sheet opens', async () => {
    mockAccount = { user: null, loading: false };
    render(<WatchCredit channels={[owner, guest('b')]} />);
    await act(async () => {});
    expect(asked).toEqual([]);
    fireEvent.click(screen.getByTestId('watch-credit'));
    const link = await screen.findByRole('link', { name: 'Subscribe to Noor' });
    expect(decodeURIComponent(link.getAttribute('href')!)).toContain('/en/video?vid=v1');
  });

  it('made for kids: names only, no links and no Subscribe', async () => {
    render(<WatchCredit channels={[owner, guest('b')]} kids />);
    expect(menu()).toBeNull();
    fireEvent.click(screen.getByTestId('watch-credit'));
    const sheet = await screen.findByTestId('collab-sheet');
    expect(sheet).toHaveTextContent('Guest b');
    expect(within(sheet).queryAllByRole('link')).toEqual([]);
    expect(within(sheet).queryByText('Subscribe')).toBeNull();
    expect(asked).toEqual([]);
  });

  it('Arabic: both names, then how many follow', () => {
    mockLang = 'ar';
    const { rerender } = render(<WatchCredit channels={[{ id: 'a', name: 'قناة نور' }, { id: 'b', name: 'السيرة' }]} />);
    expect(screen.getByTestId('watch-credit')).toHaveTextContent('والسيرة');
    expect(menu()).toHaveTextContent('اشترك');
    rerender(<WatchCredit channels={[{ id: 'a', name: 'قناة نور' }, guest('b'), guest('c'), guest('d')]} />);
    expect(screen.getByTestId('watch-credit')).toHaveTextContent('و٣ قنوات أخرى');
  });
});
