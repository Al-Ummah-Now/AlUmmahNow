import { openFirst, sameRows, saveList, toCreditChannel, withRefused, type CollaboratorRow, type RowState } from '../field';

const row = (id: string, state: RowState, analytics = false): CollaboratorRow => ({ channel: { id, name: id.toUpperCase() }, state, analytics });
const ids = (rows: readonly CollaboratorRow[]) => rows.map((one) => `${one.channel.id}:${one.state}`);

describe('the rows of the Collaborators field', () => {
  it('sends open rows only, in order', () => {
    expect(saveList([row('a', 'accepted', true), row('b', 'declined'), row('c', 'new'), row('d', 'refused'), row('e', 'waiting')]))
      .toEqual([{ channelId: 'a', analytics: true }, { channelId: 'c', analytics: false }, { channelId: 'e', analytics: false }]);
  });

  it('is changed by what Save would send, never by a closed or refused row', () => {
    const saved = [row('a', 'accepted'), row('b', 'declined')];
    expect(sameRows([row('a', 'accepted')], saved)).toBe(true);
    expect(sameRows([...saved, row('c', 'refused')], saved)).toBe(true);
    expect(sameRows([row('a', 'accepted', true)], saved)).toBe(false);
    // Invited again
    expect(sameRows([row('a', 'accepted'), row('b', 'new')], saved)).toBe(false);
    expect(sameRows([row('b', 'accepted'), row('a', 'accepted')], [row('a', 'accepted'), row('b', 'accepted')])).toBe(false);
  });

  it('shows a refused channel once, also when an older invitation of it is closed', () => {
    const saved = [row('a', 'accepted'), row('b', 'declined')];
    expect(ids(withRefused(saved, [row('a', 'accepted'), row('b', 'new')], new Set(['b'])))).toEqual(['a:accepted', 'b:refused']);
  });

  it('keeps open rows before closed ones', () => {
    expect(ids(openFirst([row('b', 'declined'), row('a', 'accepted'), row('c', 'new')]))).toEqual(['a:accepted', 'c:new', 'b:declined']);
  });

  it('names a channel that is gone in words', () => {
    expect(toCreditChannel({ id: 'x', name: '' }, 'en').name).toBe('Channel not available');
    expect(toCreditChannel({ id: 'x', name: 'A', nameLocalized: { ar: 'ألف' } }, 'ar').name).toBe('ألف');
  });
});
