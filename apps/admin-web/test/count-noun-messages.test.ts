/**
 * Arabic counts agree with their noun in the messages people read (owner 2026-12-20: «أطول من
 * ١٠٠ حرفًا» is wrong, it is «أطول من ١٠٠ حرف»). One and two are words, 3–10 take the plural,
 * 11–99 the accusative singular, 100+ the genitive singular; the dual's case follows the sentence
 * («أطول من حرفين», «اكتب حرفين»). Each message is checked at 1, 2, 3, 10, 11, 99, 100, 101 and
 * 1000. scripts/ci/check-arabic-count-nouns.ts keeps new messages from writing `{max} حرفًا`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  API_ERROR_CATALOGUE,
  AR_TRANSLATIONS,
  BULK_EDIT_AR,
  BULK_EDIT_EN,
  CHANNEL_ROLES_AR,
  CONTACT_AR,
  LIBRARY_AR,
  STUDIO_AR,
  fillTemplate,
  formatCountNoun,
} from '@al-ummah/shared-types';
import { createTranslator } from '../src/i18n/translate';

const COUNTS = [1, 2, 3, 10, 11, 99, 100, 101, 1000] as const;

/** The message filled with each count, as a count → text table. */
function table(fill: (n: number) => string): Record<number, string> {
  return Object.fromEntries(COUNTS.map((n) => [n, fill(n)]));
}

describe('Arabic counted nouns in messages', () => {
  it('a title over the limit: «أطول من ١٠٠ حرف» (bulk rename, the owner’s report)', () => {
    assert.deepEqual(table((max) => fillTemplate('ar', BULK_EDIT_AR.rename.problemTooLong, { max })), {
      1: 'أطول من حرف واحد',
      2: 'أطول من حرفين',
      3: 'أطول من ٣ أحرف',
      10: 'أطول من ١٠ أحرف',
      11: 'أطول من ١١ حرفًا',
      99: 'أطول من ٩٩ حرفًا',
      100: 'أطول من ١٠٠ حرف',
      101: 'أطول من ١٠١ حرف',
      1000: 'أطول من ١٠٠٠ حرف',
    });
    assert.equal(fillTemplate('en', BULK_EDIT_EN.rename.problemTooLong, { max: 1 }), 'Over 1 character');
    assert.equal(fillTemplate('en', BULK_EDIT_EN.rename.problemTooLong, { max: 100 }), 'Over 100 characters');
  });

  it('bulk edit counts its videos: «تعديل ٦ مرئيات», «تم تحديث مرئيين»', () => {
    const videos = {
      1: 'مرئي واحد',
      2: 'مرئيين',
      3: '٣ مرئيات',
      10: '١٠ مرئيات',
      11: '١١ مرئيًا',
      99: '٩٩ مرئيًا',
      100: '١٠٠ مرئي',
      101: '١٠١ مرئي',
      1000: '١٠٠٠ مرئي',
    };
    const expected = (before: string, after = '') =>
      Object.fromEntries(Object.entries(videos).map(([n, text]) => [n, `${before}${text}${after}`]));
    const ar = (template: string) => table((count) => fillTemplate('ar', template, { count }));
    assert.deepEqual(ar(BULK_EDIT_AR.title), expected('تعديل '));
    assert.deepEqual(ar(BULK_EDIT_AR.panelTitle), expected('تعديل '));
    assert.deepEqual(ar(BULK_EDIT_AR.done), expected('تم تحديث '));
    assert.deepEqual(ar(BULK_EDIT_AR.confirmTitle), expected('تطبيق على ', '؟'));
    assert.deepEqual(ar(BULK_EDIT_AR.undone), {
      1: 'تم التراجع. عاد مرئي واحد كما كان.',
      2: 'تم التراجع. عاد مرئيان كما كانا.',
      3: 'تم التراجع. عادت ٣ مرئيات كما كانت.',
      10: 'تم التراجع. عادت ١٠ مرئيات كما كانت.',
      11: 'تم التراجع. عاد ١١ مرئيًا كما كانت.',
      99: 'تم التراجع. عاد ٩٩ مرئيًا كما كانت.',
      100: 'تم التراجع. عاد ١٠٠ مرئي كما كانت.',
      101: 'تم التراجع. عاد ١٠١ مرئي كما كانت.',
      1000: 'تم التراجع. عاد ١٠٠٠ مرئي كما كانت.',
    });
    assert.equal(fillTemplate('en', BULK_EDIT_EN.done, { count: 1 }), '1 video updated');
    assert.equal(fillTemplate('en', BULK_EDIT_EN.undone, { count: 2 }), 'Undone. 2 videos are back as they were.');
  });

  it('no «من» between a count and its noun: delete, playlists, library, caption minutes', () => {
    const ar = (template: string, count: number, name = 'count') => fillTemplate('ar', template, { [name]: count });
    const bulkTitle = STUDIO_AR.videos.confirmDelete.bulkTitle;
    assert.deepEqual([2, 3, 11, 100].map((n) => ar(bulkTitle, n)), ['حذف مرئيين؟', 'حذف ٣ مرئيات؟', 'حذف ١١ مرئيًا؟', 'حذف ١٠٠ مرئي؟']);
    const p = AR_TRANSLATIONS.playlistTools;
    assert.deepEqual([2, 6, 12].map((n) => ar(p.newWithOther, n)), ['قائمة تشغيل جديدة بمرئيين', 'قائمة تشغيل جديدة بـ ٦ مرئيات', 'قائمة تشغيل جديدة بـ ١٢ مرئيًا']);
    assert.deepEqual([1, 2, 5].map((n) => ar(p.addQueued, n).split(' إلى ')[0]), ['تجري إضافة مرئي آخر', 'تجري إضافة مرئيين آخرين', 'تجري إضافة ٥ مرئيات أخرى']);
    assert.deepEqual([1, 2, 5].map((n) => ar(LIBRARY_AR.videosCount, n)), ['مرئي واحد', 'مرئيان', '٥ مرئيات']);
    const t = createTranslator('ar');
    assert.equal(t('captionMinutes.overdraftLine', { count: '٢' }), 'تجاوز الرصيد بدقيقتين، تُسدَّد أولًا من رصيد الشهر القادم أو من منحة.');
    assert.match(t('jobs.failedBanner', { count: 2 }), /^فشلت مهمتان في الخلفية وتحتاجان إلى/);
  });

  it('the admin translation cut: «أطول من ١٠٠ حرف فقُصّت»', () => {
    const t = createTranslator('ar');
    assert.deepEqual(table((max) => t('localized.cut', { lang: 'العربية', max })), {
      1: 'ترجمة العربية أطول من حرف واحد فقُصّت. راجع نهايتها قبل الحفظ.',
      2: 'ترجمة العربية أطول من حرفين فقُصّت. راجع نهايتها قبل الحفظ.',
      3: 'ترجمة العربية أطول من ٣ أحرف فقُصّت. راجع نهايتها قبل الحفظ.',
      10: 'ترجمة العربية أطول من ١٠ أحرف فقُصّت. راجع نهايتها قبل الحفظ.',
      11: 'ترجمة العربية أطول من ١١ حرفًا فقُصّت. راجع نهايتها قبل الحفظ.',
      99: 'ترجمة العربية أطول من ٩٩ حرفًا فقُصّت. راجع نهايتها قبل الحفظ.',
      100: 'ترجمة العربية أطول من ١٠٠ حرف فقُصّت. راجع نهايتها قبل الحفظ.',
      101: 'ترجمة العربية أطول من ١٠١ حرف فقُصّت. راجع نهايتها قبل الحفظ.',
      1000: 'ترجمة العربية أطول من ١٠٠٠ حرف فقُصّت. راجع نهايتها قبل الحفظ.',
    });
  });

  it('an object takes the accusative: «اكتب حرفًا واحدًا على الأكثر»', () => {
    const t = createTranslator('ar');
    assert.deepEqual(table((max) => t('localized.tooLong', { max })), {
      1: 'اكتب حرفًا واحدًا على الأكثر.',
      2: 'اكتب حرفين على الأكثر.',
      3: 'اكتب ٣ أحرف على الأكثر.',
      10: 'اكتب ١٠ أحرف على الأكثر.',
      11: 'اكتب ١١ حرفًا على الأكثر.',
      99: 'اكتب ٩٩ حرفًا على الأكثر.',
      100: 'اكتب ١٠٠ حرف على الأكثر.',
      101: 'اكتب ١٠١ حرف على الأكثر.',
      1000: 'اكتب ١٠٠٠ حرف على الأكثر.',
    });
    assert.equal(fillTemplate('ar', CONTACT_AR.errors.messageTooShort, { min: 20 }), 'اكتب ٢٠ حرفًا على الأقل.');
  });

  it('«آخر» before a count of days: «اليومين الأخيرين», «آخر ٢٨ يومًا»', () => {
    assert.deepEqual(table((days) => fillTemplate('ar', STUDIO_AR.dashboard.watchTime, { days })), {
      1: 'وقت المشاهدة في اليوم الأخير',
      2: 'وقت المشاهدة في اليومين الأخيرين',
      3: 'وقت المشاهدة في آخر ٣ أيام',
      10: 'وقت المشاهدة في آخر ١٠ أيام',
      11: 'وقت المشاهدة في آخر ١١ يومًا',
      99: 'وقت المشاهدة في آخر ٩٩ يومًا',
      100: 'وقت المشاهدة في آخر ١٠٠ يوم',
      101: 'وقت المشاهدة في آخر ١٠١ يوم',
      1000: 'وقت المشاهدة في آخر ١٠٠٠ يوم',
    });
  });

  it('restore windows the admin sets: «خلال يومين»', () => {
    const t = createTranslator('ar', { restoreDays: 2 });
    assert.match(t('actions.softDeletedDescription'), /خلال يومين$/);
    assert.match(createTranslator('ar', { restoreDays: 1 })('actions.softDeletedDescription'), /خلال يوم واحد$/);
    assert.match(createTranslator('ar', { restoreDays: 30 })('actions.softDeletedDescription'), /خلال ٣٠ يومًا$/);
  });

  it('team size, and the API’s agent limit, which has no noun after its number', () => {
    assert.deepEqual(table((count) => fillTemplate('ar', CHANNEL_ROLES_AR.limit, { count })), {
      1: 'حتى شخص واحد',
      2: 'حتى شخصين',
      3: 'حتى ٣ أشخاص',
      10: 'حتى ١٠ أشخاص',
      11: 'حتى ١١ شخصًا',
      99: 'حتى ٩٩ شخصًا',
      100: 'حتى ١٠٠ شخص',
      101: 'حتى ١٠١ شخص',
      1000: 'حتى ١٠٠٠ شخص',
    });
    assert.equal(API_ERROR_CATALOGUE.agent_quota_daily.ar, 'بلغت الحد اليومي لعمليات الوكلاء {limit}. حاول مرة أخرى غدًا.');
  });

  it('formatCountNoun takes the sentence’s case for one and two', () => {
    assert.equal(formatCountNoun('ar', 2, 'day'), 'يومان');
    assert.equal(formatCountNoun('ar', 2, 'day', { grammaticalCase: 'genitive' }), 'يومين');
    assert.equal(formatCountNoun('ar', 1, 'character', { grammaticalCase: 'accusative' }), 'حرفًا واحدًا');
    assert.equal(formatCountNoun('ar', 1, 'minute', { grammaticalCase: 'accusative' }), 'دقيقة واحدة');
    assert.deepEqual(table((n) => formatCountNoun('ar', n, 'liveStream')), {
      1: 'بث مباشر واحد',
      2: 'بثان مباشران',
      3: '٣ بثوث مباشرة',
      10: '١٠ بثوث مباشرة',
      11: '١١ بثًا مباشرًا',
      99: '٩٩ بثًا مباشرًا',
      100: '١٠٠ بث مباشر',
      101: '١٠١ بث مباشر',
      1000: '١٠٠٠ بث مباشر',
    });
    assert.equal(formatCountNoun('en', 1, 'day'), '1 day');
  });
});
