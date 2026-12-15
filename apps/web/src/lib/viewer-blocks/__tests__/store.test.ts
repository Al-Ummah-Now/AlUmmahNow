/**
 * Viewer blocks on the device (wiki AUN-VIEWER-BLOCKS): what is read back from storage, the list's order,
 * and what a block hides.
 */
import {
  GUEST_STORAGE_KEY,
  MAX_LOCAL_BLOCKS,
  addEntry,
  filterBlocked,
  indexEntries,
  isSubjectBlocked,
  readEntries,
  removeEntry,
  withKnownNames,
  writeEntries,
  type BlockEntry,
} from '../store';

const at = '2026-12-01T00:00:00.000Z';
const ch = (id: string, name?: string): BlockEntry => ({ kind: 'channel', id, blockedAt: at, ...(name ? { name } : {}) });
const person = (id: string): BlockEntry => ({ kind: 'user', id, blockedAt: at });

function memory(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    data,
  };
}

describe('viewer blocks store', () => {
  it('reads back what was written, newest first, and nothing for missing or broken storage', () => {
    const storage = memory();
    const list = addEntry(addEntry([], ch('a', 'Channel A')), person('u1'));
    writeEntries(storage, GUEST_STORAGE_KEY, list);
    expect(readEntries(storage, GUEST_STORAGE_KEY)).toEqual([person('u1'), ch('a', 'Channel A')]);
    expect(readEntries(null, GUEST_STORAGE_KEY)).toEqual([]);
    expect(readEntries(memory({ [GUEST_STORAGE_KEY]: '{not json' }), GUEST_STORAGE_KEY)).toEqual([]);
    expect(readEntries(memory({ [GUEST_STORAGE_KEY]: '{"a":1}' }), GUEST_STORAGE_KEY)).toEqual([]);
  });

  it('drops entries that do not parse, duplicates, and anything past the device limit', () => {
    const raw = [ch('a'), ch('a'), { kind: 'video', id: 'v', blockedAt: at }, { kind: 'channel', id: '../x', blockedAt: at }, person('u1')];
    expect(readEntries(memory({ k: JSON.stringify(raw) }), 'k')).toEqual([ch('a'), person('u1')]);
    const many = Array.from({ length: MAX_LOCAL_BLOCKS + 5 }, (_, i) => ch(`c${i}`));
    expect(readEntries(memory({ k: JSON.stringify(many) }), 'k')).toHaveLength(MAX_LOCAL_BLOCKS);
  });

  it('clears the key when the list is empty', () => {
    const storage = memory({ k: JSON.stringify([ch('a')]) });
    writeEntries(storage, 'k', []);
    expect(storage.data.has('k')).toBe(false);
  });

  it('blocking again keeps the first entry; unblocking takes only that one', () => {
    const list = addEntry([ch('a', 'First')], ch('a', 'Again'));
    expect(list).toEqual([ch('a', 'First')]);
    expect(removeEntry([ch('a'), person('a')], 'channel', 'a')).toEqual([person('a')]);
  });

  it('keeps names the device knew for entries the account sends without one', () => {
    expect(withKnownNames([ch('a'), ch('b', 'Server B')], [ch('a', 'Known A'), ch('b', 'Old B')])).toEqual([ch('a', 'Known A'), ch('b', 'Server B')]);
  });

  it('hides by channel, and by person for what they wrote as themselves or as a channel', () => {
    const index = indexEntries([ch('blocked'), person('troll')]);
    expect(isSubjectBlocked(index, { channelId: 'blocked' })).toBe(true);
    expect(isSubjectBlocked(index, { channelId: 'other', userId: 'troll' })).toBe(true);
    expect(isSubjectBlocked(index, { channelId: 'other', userId: 'someone' })).toBe(false);
    expect(isSubjectBlocked(index, null)).toBe(false);
    const items = [{ id: 1, channelId: 'blocked' }, { id: 2, channelId: 'other' }];
    expect(filterBlocked(index, items, (i) => ({ channelId: i.channelId })).map((i) => i.id)).toEqual([2]);
    // Nothing blocked: the same array comes back
    expect(filterBlocked(indexEntries([]), items, (i) => ({ channelId: i.channelId }))).toBe(items);
  });
});
