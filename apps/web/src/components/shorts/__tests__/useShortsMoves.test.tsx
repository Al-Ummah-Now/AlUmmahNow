import { act, renderHook, waitFor } from '@testing-library/react';
import { useShortsMoves } from '../useShortsMoves';

const replace = jest.fn();
const push = jest.fn();
let query = '';
const mockRouter = { replace, push };
jest.mock('next/navigation', () => ({ useRouter: () => mockRouter, useSearchParams: () => new URLSearchParams(query) }));
const mockBlocks = { isChannelBlocked: (id: string | null) => id === 'bad' };
jest.mock('@/components/viewer-blocks/ViewerBlocksProvider', () => ({ useViewerBlocks: () => mockBlocks }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { warn: jest.fn(), debug: jest.fn() } }));
const mockChannelShorts = jest.fn();
jest.mock('@/lib/api/channels', () => ({ getChannelShorts: (...args: unknown[]) => mockChannelShorts(...args) }));
jest.mock('@/lib/navigation/navigate-or-load', () => ({ navigateOrLoad: (go: (href: string) => void, href: string) => go(href) }));

const alone = { active: false, canNext: false, canPrevious: false, queue: { status: 'idle' }, upNext: null, nextVideo: null, next: jest.fn(), previous: jest.fn() } as never;
const feed = (items: unknown[]) => { global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ items, next: null }) }) as never; };
const draw = (id: string, playback = alone) => renderHook(({ at }) => useShortsMoves(at, 'en', true, playback), { initialProps: { at: id } });

describe('moving between Shorts', () => {
  beforeEach(() => { jest.clearAllMocks(); query = ''; });

  it('replaces the address, so Back leaves the player, and goes back through what was seen', async () => {
    feed([{ id: 'x', channelId: 'bad' }, { id: 'b', title: 'Patience', channelId: 'c1', channelName: 'Noor' }]);
    const { result, rerender } = draw('a');
    await waitFor(() => expect(result.current.nextId).toBe('b'));
    expect(result.current.upNext).toMatchObject({ title: 'Patience', channel: 'Noor' });
    expect(result.current.canPrevious).toBe(false);
    await act(async () => result.current.next());
    expect(replace).toHaveBeenLastCalledWith('/en/shorts/b', { scroll: false });
    rerender({ at: 'b' });
    await waitFor(() => expect(result.current.atEnd).toBe(true));
    act(() => result.current.previous());
    expect(replace).toHaveBeenLastCalledWith('/en/shorts/a', { scroll: false });
    expect(push).not.toHaveBeenCalled();
  });

  it.each(['closed', 'on another Short', 'left with Back'])('a list that comes when the player is %s moves nothing', async (how) => {
    const waiting: Array<(value: unknown) => void> = [];
    global.fetch = jest.fn(() => new Promise((done) => { waiting.push(done); })) as never;
    window.history.replaceState(null, '', '/en/shorts/a');
    const { result, rerender, unmount } = draw('a');
    act(() => result.current.next());
    if (how === 'closed') unmount();
    else if (how === 'on another Short') rerender({ at: 'z' });
    else window.history.replaceState(null, '', '/en');
    await act(async () => waiting.forEach((answer) => answer({ ok: true, json: async () => ({ items: [{ id: 'b', channelId: 'c1' }], next: null }) })));
    expect(replace).not.toHaveBeenCalled();
    window.history.replaceState(null, '', '/');
  });

  it('says to keep looking when only blocked channels came, and goes on at the next press', async () => {
    let read = 0;
    global.fetch = jest.fn(async () => { read += 1; return { ok: true, json: async () => ({ items: [{ id: `n${read}`, channelId: read < 11 ? 'bad' : 'c1' }], next: `n${read}` }) }; }) as never;
    const { result } = draw('a');
    await waitFor(() => expect(read).toBeGreaterThanOrEqual(5));
    await act(async () => undefined);
    expect([result.current.atEnd, result.current.keepLooking]).toEqual([false, false]);
    await act(async () => result.current.next());
    expect([result.current.atEnd, result.current.keepLooking]).toEqual([false, true]);
    expect(replace).not.toHaveBeenCalled();
    await act(async () => result.current.next());
    expect(replace).toHaveBeenLastCalledWith('/en/shorts/n11', { scroll: false });
  });

  it('at the end it stays', async () => {
    feed([]);
    const { result } = draw('a');
    await waitFor(() => expect(result.current.atEnd).toBe(true));
    await act(async () => result.current.next());
    expect(replace).not.toHaveBeenCalled();
    expect(result.current.upNext).toBeNull();
  });

  it("inside a channel's list it keeps to the channel", async () => {
    query = 'channel=c7';
    mockChannelShorts.mockResolvedValue({ data: [{ id: 'a' }, { id: 'c' }], cursor: '' });
    feed([]);
    const { result } = draw('a');
    await waitFor(() => expect(result.current.nextId).toBe('c'));
    await act(async () => result.current.next());
    expect(replace).toHaveBeenLastCalledWith('/en/shorts/c?channel=c7', { scroll: false });
  });

  it("inside a playlist the playlist's own moves come first", async () => {
    feed([]);
    const list = { ...(alone as object), active: true, canNext: true, canPrevious: true, queue: { status: 'ready' }, nextVideo: { id: 'p2' }, next: jest.fn(), previous: jest.fn() };
    const { result } = draw('p1', list as never);
    expect(result.current.nextId).toBe('p2');
    act(() => { result.current.next(); result.current.previous(); });
    expect(list.next).toHaveBeenCalledTimes(1);
    expect(list.previous).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
