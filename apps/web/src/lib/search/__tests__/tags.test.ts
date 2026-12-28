import { collectTags } from '../tags';
import { matchesSearch } from '../match';

describe('tag helpers', () => {
  it('collects tags by use, one spelling per normalised form', () => {
    expect(collectTags([{ tags: ['Fiqh', 'الصلاة'] }, { tags: ['fiqh', 'Seerah'] }, { tags: ['الصلاه'] }, { tags: null }]))
      .toEqual(['Fiqh', 'الصلاة', 'Seerah']);
  });
});

describe('matchesSearch', () => {
  it('matches Arabic variants and word prefixes; a blank query matches everything', () => {
    expect(matchesSearch('احكام الصلاه', 'أحكام الصَّلاة')).toBe(true);
    expect(matchesSearch('fast', 'Rules of Fasting')).toBe(true);
    expect(matchesSearch('tafsir', 'Seerah', null)).toBe(false);
    expect(matchesSearch('  ', 'anything')).toBe(true);
  });
});
