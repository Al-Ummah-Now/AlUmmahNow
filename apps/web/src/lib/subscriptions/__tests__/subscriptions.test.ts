/** @jest-environment jsdom */
/** The side menu's kept list and the visits "new" is measured from: how often each asks the API. */
jest.mock('@/services/api/subscriptions', () => ({ SubscriptionsService: { menu: jest.fn(), visit: jest.fn() } }));

import { MENU_TTL_MS, clearMenuDots, loadSubscriptionMenu, resetSubscriptionMenu, subscriptionsChanged } from '../menu-store';
import { VISIT_MS, visitChannel, visitFeed } from '../visits';
import { SubscriptionsService } from '@/services/api/subscriptions';

const service = SubscriptionsService as unknown as Record<'list' | 'menu' | 'visit', jest.Mock>;

const KEY = 'aun:subscription-menu';
const menu = (hasNew = true) => ({ data: ['a', 'b'].map((id) => ({ id, name: id, isLive: false, hasNew })), total: 2 });
const kept = () => JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as { menu: ReturnType<typeof menu> } | null;
const NOW = Date.now();

beforeEach(() => {
  resetSubscriptionMenu();
  sessionStorage.clear();
  service.menu.mockReset().mockResolvedValue(menu());
  service.visit.mockReset().mockResolvedValue({ success: true });
});

describe('the side menu list', () => {
  it('is read once while it is fresh, and again after that', async () => {
    await Promise.all([loadSubscriptionMenu('u1', NOW), loadSubscriptionMenu('u1', NOW)]);
    await loadSubscriptionMenu('u1', NOW + MENU_TTL_MS - 1);
    expect(service.menu).toHaveBeenCalledTimes(1);
    await loadSubscriptionMenu('u1', NOW + MENU_TTL_MS);
    expect(service.menu).toHaveBeenCalledTimes(2);
  });

  it("is never another account's", async () => {
    await loadSubscriptionMenu('u1', NOW);
    await loadSubscriptionMenu('u2', NOW);
    expect(service.menu).toHaveBeenCalledTimes(2);
  });

  it('is read again after subscribing or unsubscribing', async () => {
    await loadSubscriptionMenu('u1', NOW);
    subscriptionsChanged();
    await loadSubscriptionMenu('u1', NOW);
    expect(service.menu).toHaveBeenCalledTimes(2);
  });

  it('does not keep an answer that was read before a change as fresh', async () => {
    let answer!: (value: unknown) => void;
    service.menu.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const reading = loadSubscriptionMenu('u1', NOW);
    subscriptionsChanged();
    answer(menu());
    await reading;
    await loadSubscriptionMenu('u1', NOW);
    expect(service.menu).toHaveBeenCalledTimes(2);
  });

  it('is asked for again after a failure', async () => {
    service.menu.mockResolvedValueOnce(null);
    await loadSubscriptionMenu('u1', NOW);
    expect(kept()).toBeNull();
    await loadSubscriptionMenu('u1', NOW);
    expect(kept()?.menu.data).toHaveLength(2);
  });

  it('clears one dot, or all, without reading the list', async () => {
    await loadSubscriptionMenu('u1', NOW);
    clearMenuDots('u1', 'a');
    expect(kept()?.menu.data.map((c) => c.hasNew)).toEqual([false, true]);
    clearMenuDots('u1');
    expect(kept()?.menu.data.map((c) => c.hasNew)).toEqual([false, false]);
    expect(service.menu).toHaveBeenCalledTimes(1);
  });
});

describe('visits', () => {
  it('records a channel visit once, and again after the visit is over', async () => {
    await visitChannel('u1', 'a', NOW);
    await visitChannel('u1', 'a', NOW + VISIT_MS - 1);
    expect(service.visit).toHaveBeenCalledTimes(1);
    expect(service.visit).toHaveBeenCalledWith({ target: 'channel', channelId: 'a' });
    await visitChannel('u1', 'b', NOW);
    await visitChannel('u1', 'a', NOW + VISIT_MS);
    expect(service.visit).toHaveBeenCalledTimes(3);
  });

  it('tries a channel visit again when it was not recorded', async () => {
    service.visit.mockResolvedValueOnce(null);
    await visitChannel('u1', 'a', NOW);
    await visitChannel('u1', 'a', NOW);
    expect(service.visit).toHaveBeenCalledTimes(2);
  });

  it('compares the feed with the visit before this one, through refreshes', () => {
    const last = '2026-12-01T00:00:00.000Z';
    expect(visitFeed('u1', last, NOW)).toBe(Date.parse(last));
    expect(visitFeed('u1', new Date(NOW).toISOString(), NOW + 1000)).toBe(Date.parse(last));
    expect(service.visit).toHaveBeenCalledTimes(1);
    expect(visitFeed('u1', new Date(NOW).toISOString(), NOW + VISIT_MS)).toBe(NOW);
  });

  it('has nothing to compare with on a first visit', () => {
    expect(visitFeed('u1', null, NOW)).toBeNull();
    expect(service.visit).toHaveBeenCalledWith({ target: 'feed' });
  });
});
