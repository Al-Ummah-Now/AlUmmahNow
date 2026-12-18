/**
 * Natural title order (owner 2026-12-16: «المجلس الأول» … «المجلس العاشر»
 * sorted by title came out alphabetically). Number words, Arabic and English,
 * sort by value on the server's playlist order and in the bulk rename order.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { compareTitles, naturalTitleKey } from '../src/natural-title.ts';
import { sortPlaylistVideoIds } from '../src/playlist-bulk.ts';
import { naturalCompare } from '../src/bulk-order.ts';

const sorted = (titles: readonly string[], locale: 'en' | 'ar' | 'mixed' = 'mixed') => [...titles].sort((a, b) => compareTitles(a, b, locale));

/** The playlist sort the API runs, ascending by title. */
const playlistOrder = (titles: readonly string[], direction: 'asc' | 'desc' = 'asc') => {
  const ids = titles.map((_, i) => `v${i}`);
  const order = sortPlaylistVideoIds(ids, { sortMode: 'auto', sortField: 'title', sortDirection: direction }, (id) => ({ title: titles[Number(id.slice(1))] }));
  return order.map((id) => titles[Number(id.slice(1))]);
};

const BOOK = 'شرح كتاب زاد المستقنع المجلس';

describe('naturalTitleKey', () => {
  it('writes Arabic ordinals as numbers, keeping the other words', () => {
    assert.equal(naturalTitleKey(`${BOOK} الأول`), `${BOOK} 1`);
    assert.equal(naturalTitleKey(`${BOOK} العاشر`), `${BOOK} 10`);
    assert.equal(naturalTitleKey('المجلس الحادي عشر: الطهارة'), 'المجلس 11: الطهارة');
  });

  it('reads feminine forms, alef and hamza variants, tatweel and diacritics', () => {
    for (const [title, n] of [
      ['الحلقة الأولى', 1], ['الحلقة الاولى', 1], ['الحلقة الأُولَى', 1], ['الحلقة الثانية', 2], ['الحلقة الثالثة', 3],
      ['الحلقة العاشرة', 10], ['الحلقة الحادية عشرة', 11], ['الحلقة الثانية عشرة', 12], ['المجلس الاول', 1], ['المجلس الأوّل', 1],
      ['المجلـس الثانـي', 2], ['الدرس أول', 1], ['الدرس ثالث', 3],
    ] as const) {
      assert.match(naturalTitleKey(title), new RegExp(` ${n}$`), title);
    }
  });

  it('reads compounds up to and past 100', () => {
    for (const [title, n] of [
      ['المجلس الثاني عشر', 12], ['المجلس التاسع عشر', 19], ['المجلس العشرون', 20], ['المجلس الحادي والعشرون', 21],
      ['المجلس الثاني والعشرين', 22], ['المجلس الخامس والثلاثون', 35], ['المجلس التاسع والتسعون', 99], ['المجلس المائة', 100],
      ['المجلس المئة', 100], ['المجلس الحادي عشر بعد المائة', 111], ['الجزء خمسة وعشرون', 25], ['الجزء ثلاثة عشر', 13],
    ] as const) {
      assert.match(naturalTitleKey(title), new RegExp(` ${n}$`), title);
    }
  });

  it('reads Arabic-Indic digits and English number words', () => {
    assert.equal(naturalTitleKey('الدرس ١٢'), 'الدرس 12');
    assert.equal(naturalTitleKey('الدرس ۱۲'), 'الدرس 12');
    assert.equal(naturalTitleKey('Part Two'), 'Part 2');
    assert.equal(naturalTitleKey('The First Lesson'), 'The 1 Lesson');
    assert.equal(naturalTitleKey('Episode twenty-first'), 'Episode 21');
    assert.equal(naturalTitleKey('Session Twelve - Fiqh'), 'Session 12 - Fiqh');
  });

  it('leaves titles with no number as they are', () => {
    for (const title of ['زاد المستقنع', 'Fiqh of prayer', 'العلم والعمل', 'شرح الواسطية', '']) assert.equal(naturalTitleKey(title), title);
  });
});

describe('title order', () => {
  it('orders the reported playlist by its ordinals (the exact 9 titles)', () => {
    const shown = ['الأول', 'التاسع', 'الثالث', 'الثامن', 'الخامس', 'الرابع', 'السابع', 'السادس', 'العاشر'].map((w) => `${BOOK} ${w}`);
    const expected = ['الأول', 'الثالث', 'الرابع', 'الخامس', 'السادس', 'السابع', 'الثامن', 'التاسع', 'العاشر'].map((w) => `${BOOK} ${w}`);
    assert.deepEqual(playlistOrder(shown), expected);
    assert.deepEqual(playlistOrder(shown, 'desc'), [...expected].reverse());
    assert.deepEqual(sorted(shown, 'ar'), expected);
  });

  it('orders feminine and compound ordinals by value', () => {
    const expected = ['الحلقة الأولى', 'الحلقة الثانية', 'الحلقة العاشرة', 'الحلقة الحادية عشرة', 'الحلقة العشرون', 'الحلقة الحادية والعشرون', 'الحلقة المائة'];
    const [a, b, c, d, e, f, g] = expected;
    assert.deepEqual(playlistOrder([e, b, g, a, f, d, c]), expected);
    assert.deepEqual(playlistOrder([...expected].reverse()), expected);
  });

  it('mixes digits and words by value', () => {
    const titles = ['الدرس ١٠', 'الدرس الثاني', 'الدرس 3', 'الدرس الأول', 'الدرس ١١', 'الدرس التاسع'];
    assert.deepEqual(playlistOrder(titles), ['الدرس الأول', 'الدرس الثاني', 'الدرس 3', 'الدرس التاسع', 'الدرس ١٠', 'الدرس ١١']);
    assert.deepEqual(playlistOrder(['Part 10', 'Part Two', 'Part 1', 'Episode 10', 'Episode 2', 'Part Third']), ['Episode 2', 'Episode 10', 'Part 1', 'Part Two', 'Part Third', 'Part 10']);
    assert.deepEqual(sorted(['Lesson tenth', 'Lesson first', 'Lesson 2'], 'en'), ['Lesson first', 'Lesson 2', 'Lesson tenth']);
  });

  it('keeps Arabic before English in a mixed list, each in natural order', () => {
    const titles = ['Part Two', 'المجلس الثاني', 'Part One', 'المجلس الأول'];
    assert.deepEqual(playlistOrder(titles), ['المجلس الأول', 'المجلس الثاني', 'Part One', 'Part Two']);
  });

  it('compares the words around the number as usual', () => {
    const titles = ['كتاب الصيام المجلس الأول', 'كتاب الصلاة المجلس الثاني', 'كتاب الصلاة المجلس الأول'];
    assert.deepEqual(playlistOrder(titles), ['كتاب الصلاة المجلس الأول', 'كتاب الصلاة المجلس الثاني', 'كتاب الصيام المجلس الأول']);
  });

  it('is stable for titles with no number and equal keys', () => {
    const titles = ['باب الطهارة', 'باب الصلاة', 'Intro', 'باب الطهارة', 'باب الزكاة'];
    const once = playlistOrder(titles);
    assert.deepEqual(once, ['باب الزكاة', 'باب الصلاة', 'باب الطهارة', 'باب الطهارة', 'Intro']);
    assert.deepEqual(playlistOrder(once), once);
    // Same value written two ways keeps the stored order
    const ids = ['a', 'b'];
    const titleOf: Record<string, string> = { a: 'الدرس الثاني', b: 'الدرس 2' };
    assert.deepEqual(sortPlaylistVideoIds(ids, { sortMode: 'auto', sortField: 'title', sortDirection: 'asc' }, (id) => ({ title: titleOf[id] })), ['a', 'b']);
  });

  it('treats / and \\ as separators, like a space (owner 2026-12-16)', () => {
    // Numbers and number words on either side keep their own values
    assert.deepEqual(playlistOrder(['شرح الزاد/المجلس العاشر', 'شرح الزاد/المجلس الثاني']), ['شرح الزاد/المجلس الثاني', 'شرح الزاد/المجلس العاشر']);
    assert.deepEqual(playlistOrder(['Part 2/Lesson 11', 'Part 2/Lesson 10', 'Part 10/Lesson 1']), ['Part 2/Lesson 10', 'Part 2/Lesson 11', 'Part 10/Lesson 1']);
    assert.deepEqual(playlistOrder(['1\\10', '1\\2']), ['1\\2', '1\\10']);
    assert.deepEqual(sorted(['1\\10', '1\\2', '1/9'], 'en'), ['1\\2', '1/9', '1\\10']);
    // A slash never joins two number words or splits one
    assert.equal(naturalTitleKey('الحادي/عشر'), '1 10');
    assert.equal(naturalTitleKey('Part twenty/one'), 'Part 20 1');
    // Only the separator differs: equal, and the stored order is kept, in both collations
    for (const locale of ['en', 'ar', 'mixed'] as const) {
      assert.equal(compareTitles('A/B', 'A B', locale), 0, locale);
      assert.equal(compareTitles('A\\B', 'A/B', locale), 0, locale);
      assert.equal(compareTitles('الدرس/الأول', 'الدرس الأول', locale), 0, locale);
    }
    assert.deepEqual(playlistOrder(['A\\B', 'A B', 'A/B']), ['A\\B', 'A B', 'A/B']);
    assert.deepEqual(playlistOrder(['A/B', 'A\\B', 'A B']), ['A/B', 'A\\B', 'A B']);
    // Full-width and division slashes count too
    assert.equal(naturalTitleKey('الجزء ١／الدرس ٢'), 'الجزء 1 الدرس 2');
    assert.equal(naturalTitleKey('Part 1∕2'), 'Part 1 2');
  });

  it('is what the bulk rename order uses too', () => {
    assert.ok(naturalCompare('المجلس الثاني', 'المجلس العاشر', 'ar') < 0);
    assert.ok(naturalCompare('Lesson Two', 'Lesson ten') < 0);
    assert.equal(naturalCompare('alpha', 'ALPHA'), 0);
  });
});
