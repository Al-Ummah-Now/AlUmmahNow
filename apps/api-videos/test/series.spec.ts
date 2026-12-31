/**
 * Numbered series continue in order (lib/playlistSuggest/next.ts; the owner's 2026-11-11 rule "not 1 leading to
 * 11 and 2 leading to 11").
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { findSeriesNext, hasSeriesNumber } from '../src/lib/playlistSuggest/next';
import { normalizeTitle } from '../src/lib/series';

const v = (id: string, ...titles: string[]) => ({ id, titles });
const lessons = (...ns: number[]) => ns.map((n) => v(`l${n}`, `Lesson ${n}`));

describe('findSeriesNext', () => {
  it('1 → 2, never 1 → 11', () => {
    assert.equal(findSeriesNext(v('l1', 'Lesson 1'), lessons(11, 2, 1, 10, 3)), 'l2');
  });

  it('9 → 10', () => {
    assert.equal(findSeriesNext(v('l9', 'Lesson 9'), lessons(1, 10, 9, 2)), 'l10');
  });

  it('2 → 3 when 11 exists', () => {
    assert.equal(findSeriesNext(v('l2', 'Lesson 2'), lessons(11, 3, 2, 1)), 'l3');
  });

  it('padded numbers: "01" → "02"', () => {
    const series = [v('a', 'Tafsir 01'), v('b', 'Tafsir 02'), v('c', 'Tafsir 10')];
    assert.equal(findSeriesNext(v('a', 'Tafsir 01'), series), 'b');
  });

  it('Arabic-Indic digits, tatweel, diacritics and punctuation', () => {
    const series = [v('a', 'الدرس ١'), v('b', 'الـدَّرْسُ - ٢'), v('k', 'الدرس ١١')];
    assert.equal(findSeriesNext(v('a', 'الدرس ١'), series), 'b');
    assert.equal(normalizeTitle('الحلقةُ  ٣!'), 'الحلقة 3');
  });

  it('Arabic and English series words ("الحلقة ٣", "Episode 3")', () => {
    assert.equal(findSeriesNext(v('e3', 'Episode 3'), [v('e3', 'Episode 3'), v('e4', 'episode  4'), v('x', 'Episode 3 extra')]), 'e4');
    assert.equal(findSeriesNext(v('h3', 'الحلقة ٣'), [v('h4', 'الحلقة 4'), v('h3', 'الحلقة ٣')]), 'h4');
  });

  it('the translated title continues the series too', () => {
    const series = [v('a', 'Lesson 1', 'الدرس ١'), v('b', 'Second lesson', 'الدرس ٢')];
    assert.equal(findSeriesNext(v('a', 'Lesson 1', 'الدرس ١'), series), 'b');
  });

  it('several numbers: the one that varies across the channel ("Part 2 – 2024")', () => {
    const series = [v('p1', 'Part 1 – 2024'), v('p2', 'Part 2 – 2024'), v('p3', 'Part 3 – 2024'), v('y', 'Part 2 – 2025')];
    assert.equal(findSeriesNext(v('p2', 'Part 2 – 2024'), series), 'p3');
  });

  it('a gap: 3 missing → 4', () => {
    assert.equal(findSeriesNext(v('l2', 'Lesson 2'), lessons(1, 2, 4, 5)), 'l4');
  });

  it('the series end, and titles without a number: nothing (the related ranking decides)', () => {
    assert.equal(findSeriesNext(v('l5', 'Lesson 5'), lessons(1, 2, 3, 4, 5)), null);
    assert.equal(findSeriesNext(v('x', 'Introduction'), lessons(1, 2)), null);
    // Another series with a number is not this one's continuation
    assert.equal(findSeriesNext(v('a', 'Fiqh 1'), [v('b', 'Seerah 2')]), null);
  });
});

describe('the next video reads titles as the suggested playlists do (D22, owner 2026-12-31)', () => {
  const list = (...titles: string[]) => titles.map((t) => v(t, t));
  const next = (title: string, all: ReturnType<typeof list>) => findSeriesNext(v(title, title), all);

  it('stays in the season; after its last episode, episode 1 of the next season if there is one', () => {
    const all = list('السيرة 2 ｜ الحلقة 1', 'السيرة 3 ｜ الحلقة 1', 'السيرة 2 ｜ الحلقة 2', 'السيرة 3 ｜ الحلقة 2', 'السيرة 5 ｜ الحلقة 1');
    assert.equal(next('السيرة 2 ｜ الحلقة 1', all), 'السيرة 2 ｜ الحلقة 2');
    assert.equal(next('السيرة 2 ｜ الحلقة 2', all), 'السيرة 3 ｜ الحلقة 1');
    assert.equal(next('السيرة 3 ｜ الحلقة 2', all), null, 'season 4 is not there: never season 5');
  });

  it('«ويبقى الأثر»: episodes with their own names, seasons that miss episode 1, an unnumbered first season', () => {
    const [s1a, s1b] = ['محمد إلهامي ｜ ويبقى الأثر ｜ 1. مميزات قراءة المذكرات', 'محمد إلهامي ｜ ويبقى الأثر ｜ 12. مذكرات جون بيركنز القاتل الاقتصادي'];
    const [s2a, s2b] = ['ويبقى الأثر 2 ｜ 12. مذكرات سعد الدين الشاذلي ｜ محمد إلهامي', 'ويبقى الأثر 2 ｜ 15. مذكرات أحمد عرابي ｜ محمد إلهامي'];
    const [s3a, s3b] = ['ويبقى الأثر 3 ｜ 7. مذكرات أسامة بن منقذ ｜ محمد إلهامي', 'ويبقى الأثر 3 ｜ 13. مذكرات الأسير حسن سلامة ｜ محمد إلهامي'];
    const [s4a, s4b] = ['ويبقى الأثر 4 ｜ 1. مذكرات الغزالي ｜ محمد إلهامي', 'ويبقى الأثر 4 | 4. رحلة رفاعة الطهطاوي | محمد إلهامي'];
    const all = list(s4b, s2b, s3b, s1b, s2a, s4a, s3a, s1a);
    assert.deepEqual([s1a, s1b, s2a, s2b, s3a, s3b, s4a, s4b].map((t) => next(t, all)), [s1b, null, s2b, null, s3b, s4a, s4b, null]);
    const first = 'ويبقى الأثر 2 ｜ 1. طرائف المذكرات ｜ محمد إلهامي';
    assert.equal(next(s1b, [...all, v(first, first)]), first, 'the unnumbered season goes on to season 2');
  });

  it('«فلسطين في دقيقة»: by the number in brackets, then the unnumbered ones by day', () => {
    const order = [
      'ألش خانة ｜ فلسطين في دقيقة (٤) - اليوم ١٥٣ من الطوفان  (٧مارس2024)', 'فلسطين في دقيقة (١٦) ： اليوم ١٧٢-١٧٣ من الطوفان (٢٦-٢٧ مارس ٢٠٢٤)',
      'فلسطين في دقيقة (٥٣) ｜ يافا ! ｜ ١٦-٢٥ يوليو ٢٠٢٤', 'فلسطين في دقيقة (٥٥) .. وتطورات مهمة ｜ اليوم ٣٣١', 'فلسطين في دقيقة (٦٥) ｜ البال ستي اليمني! ｜ اليوم ٤٥٤',
      'فلسطين في دقيقة (٦٦) ｜ الأخيرة إن شاء الله', 'عودة فلسطين في دقيقة ｜ التغطية مستمرة .. ｜ اليوم ٦٧٤', 'فلسطين في دقيقة ｜ المساعدات.. Mission Impossible ｜ اليوم ٦٧٦',
    ];
    const all = list(...[...order].reverse());
    assert.deepEqual(order.map((t) => next(t, all)), [...order.slice(1), null]);
  });

  it('«وبعدين»: the name at the end, episode 2 twice', () => {
    const [one, two, again, three] = ['الاستبداد والعجز الجماعي - وبعدين ( ١)', 'الوطن المستعبد - وبعدين (٢)', 'كيف نصبح أحرارا؟ - وبعدين (٢)', 'تمييز الخبيث من الطيب - وبعدين (٣)'];
    const all = list(one, two, again, three);
    assert.deepEqual([one, two, again, three].map((t) => next(t, all)), [two, three, three, null]);
  });

  it('numbers in words, and a trailer of the series, which has no place in it', () => {
    const all = list('الفقه ｜ الحلقة الأولى ｜ الطهارة', 'الفقه ｜ الحلقة الثانية ｜ الصلاة');
    assert.equal(next('الفقه ｜ الحلقة الأولى ｜ الطهارة', all), 'الفقه ｜ الحلقة الثانية ｜ الصلاة');
    assert.equal(hasSeriesNumber(['الحلقة الأولى']), true);
    const palace = list('قصة الفتح ｜ 1. أول', 'قصة الفتح ｜ 2. ثان', 'قصة الفتح ｜ 3. ثالث', 'قصة الفتح ｜ إعلان');
    assert.equal(next('قصة الفتح ｜ 3. ثالث', palace), null);
    assert.equal(next('قصة الفتح ｜ إعلان', palace), null);
  });
});
