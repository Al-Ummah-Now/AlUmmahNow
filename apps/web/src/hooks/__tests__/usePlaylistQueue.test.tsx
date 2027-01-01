import { act, renderHook } from '@testing-library/react';
import { usePlaylistQueue } from '../usePlaylistQueue';

const mockFetch = jest.fn();
jest.mock('@/lib/api/playlist-queue', () => ({ fetchQueue: (...args: unknown[]) => mockFetch(...args) }));

const page = (position: number | null, ids: string[]) => ({ ok: true, page: { playlist: { id: 'L' }, total: 3, exact: true, position, nextPosition: null, items: ids.map((id, i) => ({ id, index: i, position: i })) } });

describe('whether the list has said where the video is', () => {
  it('asks at the start, and again on a video the loaded page does not have; not on one it has', async () => {
    const answers: Array<(value: unknown) => void> = [];
    mockFetch.mockImplementation(() => new Promise((done) => { answers.push(done); }));
    const { result, rerender } = renderHook(({ id }) => usePlaylistQueue('L', id, null), { initialProps: { id: 'a' } });
    expect(result.current.asking).toBe(true);
    await act(async () => answers[0](page(0, ['a', 'b'])));
    expect(result.current.asking).toBe(false);
    rerender({ id: 'b' });
    expect([result.current.asking, result.current.position]).toEqual([false, 1]);
    rerender({ id: 'c' });
    expect([result.current.status, result.current.asking]).toEqual(['ready', true]);
    await act(async () => answers[2]({ ok: false, status: 500 }));
    expect([result.current.status, result.current.asking]).toEqual(['error', false]);
  });

  it('without a list there is nothing to ask', () => {
    expect(renderHook(() => usePlaylistQueue(null, 'a', null)).result.current.asking).toBe(false);
  });
});
