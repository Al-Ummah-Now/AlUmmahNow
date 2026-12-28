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
      expect(value.draft.replace(/, $/, '')).toBe(kept.join(', '));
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

  // What was refused never swallows the separator after it, or the next tag would run into it
  describe.each([',', '،'])('after a refused tag and "%s"', (comma) => {
    const long = 'x'.repeat(60);
    const full = Array.from({ length: 30 }, (_, i) => `t${i}`);
    const next = (value: TagFieldValue) => tagProblem(value) && type(`hajj${comma}`, value);

    it('the next tag typed is its own', () => {
      expect(type(`${long}${comma}`).draft).toBe(`${long}${comma}`);
      expect(type(`${long}${comma}fiqh${comma}hajj${comma}`)).toEqual({ tags: ['fiqh', 'hajj'], draft: `${long}, ` });
    });

    it.each([`${long}${comma}`, `${long}${comma} `, `${long}${comma} fiqh`, `fiqh${comma}${long}${comma}salah`])('so it is after Enter, a paste or leaving the field (%#)', (text) => {
      const settled = commitTags({ tags: [], draft: text });
      expect(settled.draft).toBe(`${long}, `);
      expect(commitTags(settled)).toEqual(settled);
      expect(next(settled)).toEqual({ tags: [...settled.tags, 'hajj'], draft: `${long}, ` });
    });

    it('a full list keeps each refused tag apart', () => {
      const typed = type(`fiqh${comma}salah${comma}`, { tags: full, draft: '' });
      expect(typed).toEqual({ tags: full, draft: `fiqh${comma}salah${comma}` });
      expect(commitTags(typed)).toEqual({ tags: full, draft: 'fiqh, salah, ' });
      expect(tagProblem(typed)).toBe('too_many');
      // Once there is room again, they are two tags
      expect(commitTags({ tags: full.slice(2), draft: typed.draft }).tags.slice(-2)).toEqual(['fiqh', 'salah']);
    });
  });

  it('text refused on its own stays as it is, ready to shorten', () => {
    expect(commitTags({ tags: [], draft: 'x'.repeat(60) }).draft).toBe('x'.repeat(60));
  });

  it('adds picked tags once, up to the limit', () => {
    expect(addTags({ tags: ['Fiqh'], draft: 'x' }, ['fiqh', 'صلاة', 'more'], 2)).toEqual({ tags: ['Fiqh', 'صلاة'], draft: 'x' });
  });
});
