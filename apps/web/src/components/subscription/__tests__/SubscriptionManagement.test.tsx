/** @jest-environment jsdom */
/** "All subscriptions" with more than one page of channels (#375). */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

type Row = { id: string; name: string; nameLocalized: { ar: string }; hasNew: boolean; isLive: boolean; latestVideoAt: string | null; handle?: string; subscribersCount?: number };
let rows: Row[] = [];
let mockLang: 'en' | 'ar' = 'en';
const mockUnsubscribe = jest.fn();

jest.mock('@/services/api/subscriptions', () => ({ SubscriptionsService: { list: jest.fn(), visit: jest.fn(), menu: jest.fn(), resubscribe: jest.fn() } }));
jest.mock('@/lib/api/channels', () => ({ unsubscribeFromChannel: (...a: unknown[]) => mockUnsubscribe(...a) }));
jest.mock('@/components/AuthProvider/authContext', () => { const user = { id: 'u1' }; return { useAuth: () => ({ user }) }; });
jest.mock('@/components/help/HelpLink', () => ({ HelpLink: () => null }));
const mockConfirm = jest.fn(async (_options: { title: string }) => true);
jest.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => ({ confirm: mockConfirm, dialog: null }) }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang === 'ar' ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLang,
    dir: mockLang === 'ar' ? 'rtl' : 'ltr',
  }),
}));

import { SubscriptionManagement } from '../SubscriptionManagement';
import { dismissUndoToast, undoToastSnapshot } from '@/lib/undo-toast';
import { SubscriptionsService } from '@/services/api/subscriptions';

const service = SubscriptionsService as unknown as Record<'list' | 'menu' | 'visit' | 'resubscribe', jest.Mock>;

const row = (i: number): Row => ({ id: `c${i}`, name: `Channel ${i}`, handle: `h${i}`, subscribersCount: i === 1 ? 0 : 1200, nameLocalized: { ar: `قناة ${i}` }, hasNew: i < 3, isLive: i === 0, latestVideoAt: i === 5 ? null : new Date(Date.now() - 3600_000).toISOString() });
const items = () => screen.queryAllByTestId('subscription-item');
const ids = () => items().map((el) => el.dataset.channelId);

beforeEach(() => {
  mockLang = 'en';
  localStorage.clear();
  dismissUndoToast();
  // Nothing comes into view by itself here
  global.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} } as never;
  rows = Array.from({ length: 130 }, (_, i) => row(i));
  service.list.mockReset().mockImplementation(async ({ page, pageSize, filter, q }: { page: number; pageSize: number; filter: string; q: string }) => {
    const match = rows.filter((r) => (filter === 'new' ? r.hasNew : filter === 'live' ? r.isLive : true) && r.name.includes(q));
    return { data: match.slice((page - 1) * pageSize, page * pageSize), total: match.length, counts: { all: rows.length, new: rows.filter((r) => r.hasNew).length, live: rows.filter((r) => r.isLive).length } };
  });
  service.visit.mockReset().mockResolvedValue({ success: true });
  mockUnsubscribe.mockReset().mockImplementation(async (id: string) => { rows = rows.filter((r) => r.id !== id); return { success: true, result: { channelId: id, isSubscribed: false, subscriberCount: 1, unsubscribed: ['me', 'mine'], bell: 'all' } }; });
  service.resubscribe.mockReset().mockResolvedValue(true);
});

async function open() {
  render(<SubscriptionManagement />);
  await waitFor(() => expect(items().length).toBeGreaterThan(0));
}

it('counts every subscription and pages to the last one', async () => {
  // Two full pages and a short last one
  rows = rows.slice(0, 50);
  await open();
  expect(screen.getByTestId('subscriptions-total')).toHaveTextContent('50 channels');
  expect(items()).toHaveLength(24);
  while (screen.queryByTestId('subscriptions-load-more')) {
    const before = items().length;
    fireEvent.click(screen.getByTestId('subscriptions-load-more'));
    await waitFor(() => expect(items().length).toBeGreaterThan(before));
  }
  expect(service.list.mock.calls.map(([query]) => query.page)).toEqual([1, 2, 3]);
  expect(ids()).toEqual(Array.from({ length: 50 }, (_, i) => `c${i}`));
});

it('skips no channel after unsubscribing from some', async () => {
  await open();
  for (const id of ['c3', 'c4']) {
    fireEvent.click(within(items().find((el) => el.dataset.channelId === id)!).getByRole('button'));
    await waitFor(() => expect(ids()).not.toContain(id));
  }
  expect(mockUnsubscribe).toHaveBeenCalledWith('c3', undefined, 'all');
  // The dialog covers the row, so it says which channel
  expect(mockConfirm.mock.calls[0][0].title).toBe('Unsubscribe from Channel 3?');
  expect(screen.getByTestId('subscriptions-total')).toHaveTextContent('128 channels');
  fireEvent.click(screen.getByTestId('subscriptions-load-more'));
  await waitFor(() => expect(items().length).toBeGreaterThan(24));
  expect(ids()).toEqual(rows.slice(0, items().length).map((r) => r.id));
});

it('keeps the list and says so when more channels, or an unsubscribe, fail', async () => {
  await open();
  service.list.mockResolvedValueOnce(null);
  fireEvent.click(screen.getByTestId('subscriptions-load-more'));
  expect(await screen.findByText('More channels could not be loaded.')).toBeInTheDocument();
  mockUnsubscribe.mockResolvedValueOnce({ success: false });
  fireEvent.click(within(items()[0]).getByRole('button'));
  expect(await screen.findByText('Could not unsubscribe. Please try again.')).toBeInTheDocument();
  expect(items()).toHaveLength(24);
});

it('filters, sorts and searches on the server, over all pages', async () => {
  await open();
  fireEvent.click(screen.getByTestId('subscriptions-filter-new'));
  await waitFor(() => expect(ids()).toEqual(['c0', 'c1', 'c2']));
  fireEvent.change(screen.getByTestId('subscriptions-sort'), { target: { value: 'name' } });
  await waitFor(() => expect(service.list).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'name', filter: 'new', page: 1, lang: 'en' }), expect.anything()));
  fireEvent.click(screen.getByTestId('subscriptions-filter-all'));
  const calls = service.list.mock.calls.length;
  for (const value of ['1', '12', '129']) fireEvent.change(screen.getByTestId('subscriptions-search'), { target: { value } });
  await waitFor(() => expect(ids()).toEqual(['c129']));
  // One request for the finished word, not one a letter
  expect(service.list.mock.calls.length - calls).toBeLessThanOrEqual(2);
  fireEvent.change(screen.getByTestId('subscriptions-search'), { target: { value: 'nothing' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Clear search' }));
  await waitFor(() => expect(items()).toHaveLength(24));
});

it('leaves a count of zero out of the filters', async () => {
  rows = rows.map((r) => ({ ...r, hasNew: false, isLive: r.id === 'c0' }));
  await open();
  expect(screen.getByTestId('subscriptions-filter-all').textContent).toBe('All130');
  expect(screen.getByTestId('subscriptions-filter-live').textContent).toBe('Live now1');
  expect(screen.getByTestId('subscriptions-filter-new').textContent).toBe('New videos');
});

it('drops an answer to an older question', async () => {
  await open();
  let late!: (v: unknown) => void;
  service.list.mockReturnValueOnce(new Promise((resolve) => { late = resolve; }));
  fireEvent.click(screen.getByTestId('subscriptions-filter-new'));
  fireEvent.click(screen.getByTestId('subscriptions-filter-live'));
  await waitFor(() => expect(ids()).toEqual(['c0']));
  await act(async () => late({ data: rows.slice(0, 3), total: 3, counts: { all: 130, new: 3, live: 1 } }));
  expect(ids()).toEqual(['c0']);
});

it('marks all as seen', async () => {
  await open();
  // Three have new videos; the first is also live, and says that
  expect(screen.getAllByTestId('subscription-new')).toHaveLength(2);
  service.visit.mockImplementation(async () => { rows = rows.map((r) => ({ ...r, hasNew: false })); return { success: true }; });
  fireEvent.click(screen.getByTestId('subscriptions-mark-seen'));
  await waitFor(() => expect(screen.queryAllByTestId('subscription-new')).toHaveLength(0));
  expect(service.visit).toHaveBeenCalledWith({ target: 'all' });
  expect(screen.queryByTestId('subscriptions-mark-seen')).not.toBeInTheDocument();
});

it('shows an error with a way to try again, never "no subscriptions"', async () => {
  service.list.mockResolvedValueOnce(null);
  render(<SubscriptionManagement />);
  expect(await screen.findByTestId('subscriptions-error')).toBeInTheDocument();
  expect(screen.queryByTestId('subscriptions-empty')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(items()).toHaveLength(24));
});

it('says there are none yet, without tools for an empty list', async () => {
  rows = [];
  render(<SubscriptionManagement />);
  expect(await screen.findByTestId('subscriptions-empty')).toBeInTheDocument();
  expect(screen.queryByTestId('subscriptions-tools')).not.toBeInTheDocument();
});

it('reads in Arabic: own names, count and labels', async () => {
  mockLang = 'ar';
  await open();
  expect(within(items()[0]).getByRole('heading')).toHaveTextContent('قناة 0');
  expect(within(items()[0]).getByRole('button', { name: 'مشترك. إلغاء الاشتراك في قناة 0' })).toBeInTheDocument();
  expect(screen.getByTestId('subscriptions-total')).toHaveTextContent('١٣٠ قناة');
});

const view = (name: string) => screen.getByRole('button', { name });

it('shows a grid first; one switch between it and the list keeps everything and asks for nothing', async () => {
  await open();
  const group = screen.getByRole('group', { name: 'View' });
  expect(within(group).getAllByRole('button').map((b) => [b.textContent, b.getAttribute('aria-pressed')])).toEqual([['Grid', 'true'], ['List', 'false']]);
  expect(screen.getByTestId('subscriptions-list')).toHaveAttribute('data-view', 'grid');
  fireEvent.change(screen.getByTestId('subscriptions-search'), { target: { value: 'Channel 1' } });
  // The search waits a moment; Channel 0 leaving is the sign that its answer is in
  await waitFor(() => expect(ids()[0]).toBe('c1'));
  fireEvent.click(screen.getByTestId('subscriptions-load-more'));
  await waitFor(() => expect(items().length).toBeGreaterThan(24));
  const [shown, calls] = [ids(), service.list.mock.calls.length];
  fireEvent.click(view('List'));
  expect(screen.getByTestId('subscriptions-list')).toHaveAttribute('data-view', 'list');
  expect(view('List')).toHaveAttribute('aria-pressed', 'true');
  expect(ids()).toEqual(shown);
  expect(screen.getByTestId('subscriptions-search')).toHaveValue('Channel 1');
  expect(service.list).toHaveBeenCalledTimes(calls);
});

it('remembers the view on this device, also while loading', async () => {
  await open();
  fireEvent.click(view('List'));
  cleanup();
  service.list.mockReturnValue(new Promise(() => {}));
  render(<SubscriptionManagement />);
  expect(screen.getByTestId('subscriptions-loading')).toHaveAttribute('data-view', 'list');
});

it.each(['Grid', 'List'])('%s: the channel is a link that says its state, the button is beside it, no zero count', async (name) => {
  await open();
  fireEvent.click(view(name));
  const [live, fresh, , quiet] = items();
  expect(within(live).getByRole('link')).toHaveAccessibleName('Channel 0, live now');
  expect(within(fresh).getByRole('link')).toHaveAccessibleName('Channel 1, new videos');
  expect(within(quiet).getByRole('link')).toHaveAccessibleName('Channel 3');
  expect(within(quiet).getByRole('link')).toHaveAttribute('href', '/en/@h3');
  expect(within(quiet).getByRole('button')).toHaveAccessibleName('Subscribed. Unsubscribe from Channel 3');
  expect(within(quiet).getByRole('button').closest('a')).toBeNull();
  expect(quiet).toHaveTextContent('1.2K subscribers');
  expect(fresh).not.toHaveTextContent(/subscribers/);
  expect(quiet.textContent!.includes('@h3')).toBe(name === 'List');
});

it('Undo puts the channel back where it was, as everyone who was subscribed, with its bell', async () => {
  await open();
  fireEvent.click(within(items()[3]).getByRole('button'));
  await waitFor(() => expect(ids()).not.toContain('c3'));
  const toast = undoToastSnapshot()!;
  expect(toast.message).toBe('Unsubscribed from Channel 3');
  await act(() => toast.undo!.run());
  expect(service.resubscribe).toHaveBeenCalledWith('c3', ['me', 'mine'], 'all');
  expect(ids().slice(0, 5)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4']);
  expect(screen.getByTestId('subscriptions-total')).toHaveTextContent('130 channels');
});

it('an Undo that fails says so and leaves the channel out', async () => {
  await open();
  fireEvent.click(within(items()[3]).getByRole('button'));
  await waitFor(() => expect(ids()).not.toContain('c3'));
  service.resubscribe.mockResolvedValue(false);
  await expect(undoToastSnapshot()!.undo!.run()).rejects.toThrow();
  expect(ids()).not.toContain('c3');
});

it('reads on by itself when the end comes near', async () => {
  let near: (() => void) | null = null;
  global.IntersectionObserver = class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(target: Element) { if (target.querySelector('[data-testid=subscriptions-load-more]')) near = () => this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never); }
    disconnect() {}
    unobserve() {}
  } as never;
  await open();
  await act(async () => near!());
  await waitFor(() => expect(items()).toHaveLength(48));
});

it('clearing the search keeps the filter; without subscriptions there is a way to channels', async () => {
  await open();
  fireEvent.click(screen.getByTestId('subscriptions-filter-new'));
  await waitFor(() => expect(ids()).toEqual(['c0', 'c1', 'c2']));
  fireEvent.change(screen.getByTestId('subscriptions-search'), { target: { value: 'nothing' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Clear search' }));
  await waitFor(() => expect(ids()).toEqual(['c0', 'c1', 'c2']));
  cleanup();
  rows = [];
  render(<SubscriptionManagement />);
  expect(within(await screen.findByTestId('subscriptions-empty')).getByRole('link', { name: 'Discover Channels' })).toHaveAttribute('href', '/en/channels');
});

it('keeps channels that were read while the unsubscribe question was open', async () => {
  await open();
  let answer!: (yes: boolean) => void;
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>((resolve) => { answer = resolve; }));
  fireEvent.click(within(items()[3]).getByRole('button'));
  fireEvent.click(screen.getByTestId('subscriptions-load-more'));
  await waitFor(() => expect(items()).toHaveLength(48));
  await act(async () => answer(true));
  await waitFor(() => expect(ids()).not.toContain('c3'));
  expect(items()).toHaveLength(47);
});

it('does not bring back a channel unsubscribed from while more were read', async () => {
  await open();
  const answer = service.list.getMockImplementation()!;
  let arrive!: () => void;
  service.list.mockImplementationOnce(async (query) => {
    const page = await answer(query);
    await new Promise<void>((resolve) => { arrive = resolve; });
    return page;
  });
  fireEvent.click(screen.getByTestId('subscriptions-load-more'));
  await waitFor(() => expect(arrive).toBeDefined());
  fireEvent.click(within(items()[3]).getByRole('button'));
  await waitFor(() => expect(ids()).not.toContain('c3'));
  await act(async () => arrive());
  await waitFor(() => expect(items()).toHaveLength(47));
  expect(ids()).not.toContain('c3');
});
