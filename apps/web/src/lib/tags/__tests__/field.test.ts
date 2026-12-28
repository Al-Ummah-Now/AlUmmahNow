import { addTags, commitTags, tagProblem, typeTags, type TagFieldValue } from '../field';
import rules from '../../../../../../packages/shared-types/test/fixtures/tag-rules.json';

const cases = rules.parse as Array<{ name: string; text: string; existing?: string[]; tags: string[]; tooLong?: string[]; overLimit?: string[] }>;
const type = (text: string, start: TagFieldValue = { tags: [], draft: '' }) =>
  [...text].reduce((value, letter) => typeTags(value, value.draft + letter), start);

describe('tag field state (shared cases)', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const existing = c.existing ?? [];
    const kept = [...(c.tooLong ?? []), ...(c.overLimit ?? [])];
    // Pasted at once, and typed letter by letter: the same tags, and nothing lost
    for (const value of [commitTags({ tags: existing, draft: c.text }), commitTags(type(c.text, { tags: existing, draft: '' }))]) {
      expect(value.tags).toEqual([...existing, ...c.tags]);
      expect(value.draft).toBe(kept.join(', '));
      expect(tagProblem(value)).toBe(c.tooLong ? 'too_long' : c.overLimit ? 'too_many' : null);
    }
  });
});

describe('tag field state', () => {
  it('a comma or a new hashtag finishes a tag; a space does not', () => {
    expect(type('Friday sermon')).toEqual({ tags: [], draft: 'Friday sermon' });
    expect(type('Friday sermon,')).toEqual({ tags: ['Friday sermon'], draft: '' });
    expect(type('#fiqh #')).toEqual({ tags: ['fiqh'], draft: '#' });
  });

  it('text that is too long stays, and the next tags are still added', () => {
    const long = 'x'.repeat(60);
    expect(type(`${long},`)).toEqual({ tags: [], draft: `${long},` });
    expect(type(`${long}, fiqh,`)).toEqual({ tags: ['fiqh'], draft: `${long}, ` });
  });

  it('adds picked tags once, up to the limit', () => {
    expect(addTags({ tags: ['Fiqh'], draft: 'x' }, ['fiqh', 'صلاة', 'more'], 2)).toEqual({ tags: ['Fiqh', 'صلاة'], draft: 'x' });
  });
});
