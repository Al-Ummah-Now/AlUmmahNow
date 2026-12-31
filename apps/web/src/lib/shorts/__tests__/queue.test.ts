import type { ShortsPage } from '@/lib/home/shorts';
import { ShortsQueue, feedReader } from '../queue';

const page = (ids: string[], cursor: string | null = null): ShortsPage => ({ data: ids.map((id) => ({ id, channelId: id.startsWith('b') ? 'blocked' : 'c1' })) as never, cursor });
const nothingHidden = () => false;
const blocked = (item: { channelId?: string | null }) => item.channelId === 'blocked';

describe('what the Shorts player shows next', () => {
  it('follows the public list after the Short that is open, a page at a time, to its end', async () => {
    const feed = jest.fn().mockResolvedValueOnce(page(['s2', 's3'], 's3')).mockResolvedValueOnce(page(['s4']));
    const queue = new ShortsQueue('s1', feed);
    const seen = ['s1'];
    for (let next = await queue.next('s1', nothingHidden); next; next = await queue.next(next.id, nothingHidden)) seen.push(next.id);
    expect(seen).toEqual(['s1', 's2', 's3', 's4']);
    expect(feed.mock.calls).toEqual([['s1'], ['s3']]);
  });

  it('leaves out blocked channels, also when a whole page is theirs', async () => {
    const feed = jest.fn().mockResolvedValueOnce(page(['b1', 'b2'], 'b2')).mockResolvedValueOnce(page(['s2']));
    expect((await new ShortsQueue('s1', feed).next('s1', blocked))?.id).toBe('s2');
  });

  it('reads on two Shorts before the end, once at a time', async () => {
    const feed = jest.fn().mockResolvedValueOnce(page(['s2', 's3', 's4', 's5'], 's5')).mockResolvedValue(page(['s6']));
    const queue = new ShortsQueue('s1', feed);
    await queue.next('s1', nothingHidden);
    await queue.readAhead('s2');
    expect(feed).toHaveBeenCalledTimes(1);
    await Promise.all([queue.readAhead('s3'), queue.readAhead('s3')]);
    expect(feed).toHaveBeenCalledTimes(2);
    expect(queue.peek('s5', nothingHidden)?.id).toBe('s6');
  });

  it('goes on inside the channel first, then the public list from the newest, without repeats', async () => {
    const feed = jest.fn().mockResolvedValue(page(['c2', 's9', 'c1']));
    const channel = jest.fn().mockResolvedValueOnce(page(['c1', 'c2'], 'p2')).mockResolvedValueOnce(page(['c3']));
    const queue = new ShortsQueue('c2', feed, channel);
    expect((await queue.next('c2', nothingHidden))?.id).toBe('c3');
    expect((await queue.next('c3', nothingHidden))?.id).toBe('s9');
    expect(await queue.next('s9', nothingHidden)).toBeNull();
    expect(feed.mock.calls).toEqual([[undefined]]);
  });

  it('a channel list that cannot be read, or does not have the Short, leads to the public list', async () => {
    const feed = jest.fn().mockResolvedValue(page(['s2']));
    expect((await new ShortsQueue('s1', feed, jest.fn().mockResolvedValue(null)).next('s1', nothingHidden))?.id).toBe('s2');
  });

  it('a list that cannot be read is an error, and the next try reads again', async () => {
    const feed = jest.fn().mockResolvedValueOnce(null).mockResolvedValue(page(['s2']));
    const queue = new ShortsQueue('s1', feed);
    await expect(queue.next('s1', nothingHidden)).rejects.toThrow();
    expect((await queue.next('s1', nothingHidden))?.id).toBe('s2');
  });

  it('goes on inside the channel from a Short far down its list', async () => {
    const all = Array.from({ length: 160 }, (_, i) => `c${i}`);
    const channel = jest.fn(async (after?: string) => { const at = Number(after ?? 0); return page(all.slice(at, at + 20), at + 20 < all.length ? String(at + 20) : null); });
    const feed = jest.fn();
    expect((await new ShortsQueue('c130', feed, channel).next('c130', nothingHidden))?.id).toBe('c131');
    expect(feed).not.toHaveBeenCalled();
  });

  it('many blocked ones in a row are not the end: asked again, it goes on from there', async () => {
    const all = Array.from({ length: 60 }, (_, i) => (i < 40 ? `b${i}` : `s${i}`));
    const feed = jest.fn(async (after?: string) => { const at = all.indexOf(after ?? '') + 1; return page(all.slice(at, at + 5), at + 5 < all.length ? all[at + 4] : null); });
    const queue = new ShortsQueue('start', feed);
    expect(await queue.next('start', blocked)).toBeUndefined();
    expect(feed).toHaveBeenCalledTimes(5);
    expect((await queue.next('start', blocked))?.id).toBe('s40');
    expect(feed.mock.calls[5]).toEqual(['b24']);
  });

  it('asks the public list without the account', async () => {
    const fetcher = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ items: [{ id: 's2' }], next: null }) });
    expect((await feedReader('https://api.test/', fetcher as never)('s1'))?.data.map((s) => s.id)).toEqual(['s2']);
    expect(fetcher).toHaveBeenCalledWith('https://api.test/api/v1/shorts?after=s1&limit=5', { credentials: 'omit' });
  });
});
