/**
 * The shared count formatter (@al-ummah/shared-types formatCountNoun) that videoMeta and the
 * admin use: Arabic number agreement, duals, the zero phrase, and the singular after a scale word.
 */
import { formatCountNoun, type CountNoun } from '@al-ummah/shared-types';

const sp = (s: string) => s.replace(/[  ]/g, ' ');

describe('formatCountNoun', () => {
  it('Arabic follows the count: zero phrase, one and two as words, plural 3–10, accusative 11–99, singular 100+', () => {
    expect([0, 1, 2, 3, 10, 11, 14, 99, 100, 102, 1520].map((n) => formatCountNoun('ar', n, 'comment'))).toEqual([
      'لا توجد تعليقات', 'تعليق واحد', 'تعليقان', '٣ تعليقات', '١٠ تعليقات', '١١ تعليقًا', '١٤ تعليقًا', '٩٩ تعليقًا', '١٠٠ تعليق', '١٠٢ تعليق', '١٥٢٠ تعليقًا',
    ]);
  });

  it('every noun has a zero phrase, a one, a dual and the plural forms', () => {
    const table: Partial<Record<CountNoun, string[]>> = {
      view: ['لا توجد مشاهدات', 'مشاهدة واحدة', 'مشاهدتان', '٣ مشاهدات', '١٤ مشاهدة'],
      subscriber: ['لا يوجد مشتركون', 'مشترك واحد', 'مشتركان', '٣ مشتركين', '١٤ مشتركًا'],
      newSubscriber: ['لا يوجد مشتركون جدد', 'مشترك جديد واحد', 'مشتركان جديدان', '٣ مشتركين جدد', '١٤ مشتركًا جديدًا'],
      video: ['لا توجد مرئيات', 'مرئي واحد', 'مرئيان', '٣ مرئيات', '١٤ مرئيًا'],
      like: ['لا توجد إعجابات', 'إعجاب واحد', 'إعجابان', '٣ إعجابات', '١٤ إعجابًا'],
      comment: ['لا توجد تعليقات', 'تعليق واحد', 'تعليقان', '٣ تعليقات', '١٤ تعليقًا'],
      message: ['لا توجد رسائل', 'رسالة واحدة', 'رسالتان', '٣ رسائل', '١٤ رسالة'],
      audioTrack: ['لا توجد مسارات صوتية', 'مسار صوتي واحد', 'مساران صوتيان', '٣ مسارات صوتية', '١٤ مسارًا صوتيًا'],
      user: ['لا مستخدمين', 'مستخدم واحد', 'مستخدمان', '٣ مستخدمين', '١٤ مستخدمًا'],
      section: ['لا توجد أقسام', 'قسم واحد', 'قسمان', '٣ أقسام', '١٤ قسمًا'],
    };
    for (const [noun, forms] of Object.entries(table)) {
      expect([0, 1, 2, 3, 14].map((n) => formatCountNoun('ar', n, noun as CountNoun))).toEqual(forms);
    }
  });

  it('a compact number with a scale word takes the singular (#1564)', () => {
    expect(sp(formatCountNoun('ar', 48203, 'view', { compact: true }))).toBe('٤٨٫٢ ألف مشاهدة');
    expect(sp(formatCountNoun('ar', 1520, 'video', { compact: true }))).toBe('١٫٥ ألف مرئي');
  });

  it('English: "No …", "1 …", then the plural; compact on request', () => {
    expect([0, 1, 12840].map((n) => formatCountNoun('en', n, 'like'))).toEqual(['No likes', '1 like', '12,840 likes']);
    expect(formatCountNoun('en', 2, 'audioTrack')).toBe('2 audio tracks');
    expect(formatCountNoun('en', 1500, 'view', { compact: true })).toBe('1.5K views');
  });

  it('the joiner keeps the number with its noun when asked (admin lists)', () => {
    expect(formatCountNoun('ar', 3, 'comment', { joiner: ' ' })).toBe('٣ تعليقات');
  });

  it('Studio counts (Dashboard latest video, audio-track quota): 10 and 100+ forms and English singulars', () => {
    expect(formatCountNoun('ar', 10, 'audioTrack')).toBe('١٠ مسارات صوتية');
    expect(formatCountNoun('ar', 100, 'audioTrack')).toBe('١٠٠ مسار صوتي');
    expect(formatCountNoun('ar', 9, 'comment')).toBe('٩ تعليقات');
    expect(formatCountNoun('ar', 11, 'like')).toBe('١١ إعجابًا');
    expect(formatCountNoun('ar', 100, 'like')).toBe('١٠٠ إعجاب');
    expect(formatCountNoun('en', 1, 'audioTrack')).toBe('1 audio track');
    expect(formatCountNoun('en', 1, 'comment')).toBe('1 comment');
  });

  it('new subscribers (analytics chart) in English: "No new subscribers", "1 new subscriber", plural', () => {
    expect([0, 1, 5].map((n) => formatCountNoun('en', n, 'newSubscriber'))).toEqual(['No new subscribers', '1 new subscriber', '5 new subscribers']);
  });

  it('channel sections (Studio layout limit): «١٢ قسمًا», "12 sections"', () => {
    expect(formatCountNoun('ar', 12, 'section')).toBe('١٢ قسمًا');
    expect(formatCountNoun('ar', 3, 'section')).toBe('٣ أقسام');
    expect(formatCountNoun('en', 12, 'section')).toBe('12 sections');
  });

  it('titles (bulk rename summary): Arabic CLDR plural forms and English', () => {
    expect([0, 1, 2, 6, 11, 100].map((n) => formatCountNoun('ar', n, 'title'))).toEqual([
      'لا توجد عناوين', 'عنوان واحد', 'عنوانان', '٦ عناوين', '١١ عنوانًا', '١٠٠ عنوان',
    ]);
    expect([0, 1, 2, 6].map((n) => formatCountNoun('en', n, 'title'))).toEqual([
      'No titles', '1 title', '2 titles', '6 titles',
    ]);
  });

  it('treats missing, invalid and negative counts as zero', () => {
    expect(formatCountNoun('en', undefined, 'view')).toBe('No views');
    expect(formatCountNoun('ar', 'x', 'video')).toBe('لا توجد مرئيات');
    expect(formatCountNoun('en', -4, 'comment')).toBe('No comments');
  });
  // Owner's final rule 2026-11-20 (identical on Android, Apple, Desktop and web): under 1,000 the
  // CLDR plural; from 1K the singular noun, no digit for exactly 1 or 2 («ألف», «ألفا» + noun).
  const counts = [1, 2, 3, 10, 11, 100, 1000, 1300, 2000, 2500, 3000, 8000, 11000, 1_000_000, 2_000_000, 3_000_000, 15_000_000];

  it('compact views, Arabic', () => {
    expect(counts.map((n) => sp(formatCountNoun('ar', n, 'view', { compact: true })))).toEqual([
      'مشاهدة واحدة', 'مشاهدتان', '٣ مشاهدات', '١٠ مشاهدات', '١١ مشاهدة', '١٠٠ مشاهدة',
      'ألف مشاهدة', '١٫٣ ألف مشاهدة', 'ألفا مشاهدة', '٢٫٥ ألف مشاهدة', '٣ آلاف مشاهدة', '٨ آلاف مشاهدة', '١١ ألف مشاهدة',
      '١ م مشاهدة', '٢ م مشاهدة', '٣ م مشاهدة', '١٥ م مشاهدة',
    ]);
  });

  it('compact: construct dual for billions and other nouns, plural for viewers 3–10K', () => {
    expect(formatCountNoun('ar', 2_000_000_000, 'view', { compact: true })).toBe('مليارا مشاهدة');
    expect(formatCountNoun('ar', 1_000_000_000, 'view', { compact: true })).toBe('مليار مشاهدة');
    expect(sp(formatCountNoun('ar', 3_000_000_000, 'view', { compact: true }))).toBe('٣ مليارات مشاهدة');
    expect(formatCountNoun('ar', 2000, 'subscriber', { compact: true })).toBe('ألفا مشترك');
    expect(sp(formatCountNoun('ar', 3000, 'viewer', { compact: true }))).toBe('٣ آلاف مشاهد');
    expect(formatCountNoun('ar', 3, 'viewer', { compact: true })).toBe('٣ مشاهدين');
  });

  it('compact views, English', () => {
    expect(counts.map((n) => formatCountNoun('en', n, 'view', { compact: true }))).toEqual([
      '1 view', '2 views', '3 views', '10 views', '11 views', '100 views', '1K views', '1.3K views', '2K views', '2.5K views',
      '3K views', '8K views', '11K views', '1M views', '2M views', '3M views', '15M views',
    ]);
  });

});
