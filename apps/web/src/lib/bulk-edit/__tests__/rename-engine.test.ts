/**
 * The shared bulk rename engine (packages/shared-types/src/bulk-rename.ts):
 * tokens, numbering, Arabic, duplicates and limits.
 */
import {
  applyTextEdit,
  changeCase,
  charCount,
  formatRenameNumber as formatNumber,
  formatTokenDate,
  inWrongField,
  languageFields,
  previewRename,
  removeFileExtension,
  renamedTitles,
  renameSubjectSummary,
  tidyEmptyTokens,
  renameSummary,
  replaceText,
  staggeredTimes,
  stripExtension,
  TITLE_FILE_EXTENSIONS,
  VIDEO_TITLE_MAX,
  type RenameSubject,
} from '@al-ummah/shared-types';

const files: RenameSubject[] = [
  { id: 'a', title: { en: 'clip-one', ar: '' }, filename: 'Tafsir Al-Fatiha.part1.mp4', date: '2026-03-01T10:00:00Z', channel: { en: 'Noor', ar: 'نور' } },
  { id: 'b', title: { en: 'clip-two', ar: 'درس' }, filename: 'Tafsir Al-Fatiha.part2.mov', date: '2026-03-02T10:00:00Z', channel: { en: 'Noor', ar: 'نور' } },
  { id: 'c', title: { en: 'clip-three' }, filename: 'noext', date: null, channel: { en: 'Noor', ar: 'نور' } },
];

describe('swapping English and Arabic', () => {
  const list: RenameSubject[] = [
    { id: 'both', title: { en: 'درس في الصبر', ar: 'On patience' } },
    { id: 'one', title: { en: 'الصلاة', ar: '' } },
    { id: 'right', title: { en: 'Fasting', ar: 'الصيام' } },
    { id: 'half', title: { en: 'Questions', ar: '' } },
  ];

  it('moves each text to the other field, emptied fields included, and marks the misplaced ones', () => {
    const rows = previewRename(list, { rule: { kind: 'swap' }, languages: ['en', 'ar'], excluded: ['right', 'half'] });
    expect(renamedTitles(rows)).toEqual({ both: { en: 'On patience', ar: 'درس في الصبر' }, one: { en: '', ar: 'الصلاة' } });
    expect(rows.flatMap((r) => r.problems)).toEqual([]);
    expect(rows.filter((r) => r.wrongField).map((r) => `${r.id}-${r.language}`)).toEqual(['both-en', 'one-en', 'both-ar']);
  });

  it('never writes half of a swap, even for a text over the limit', () => {
    const long = 'ا'.repeat(VIDEO_TITLE_MAX + 5);
    expect(renamedTitles(previewRename([{ id: 'x', title: { en: long, ar: 'Short' } }], { rule: { kind: 'swap' }, languages: ['en', 'ar'] }))).toEqual({ x: { en: 'Short', ar: long } });
  });

  it.each([
    ['Arabic alone in English', { en: 'درس في الصبر' }, true],
    ['English alone in Arabic', { ar: 'On patience' }, true],
    ['both the wrong way round', { en: 'الصلاة', ar: 'Prayer' }, true],
    ['Arabic with a link', { en: 'شاهد المزيد https://example.com/a-long-english-path' }, true],
    ['both right', { en: 'Prayer', ar: 'الصلاة' }, false],
    ['both English', { en: 'Prayer', ar: 'Prayer' }, false],
    ['both Arabic', { en: 'الصلاة', ar: 'الصلاة' }, false],
    ['mixed scripts', { en: 'Tafsir سورة البقرة' }, false],
    ['a transliterated word', { en: 'Surah الفاتحة explained' }, false],
    ['digits only', { en: '2026 - 12' }, false],
    ['nothing', {}, false],
  ])('%s', (_name, title, wrong) => expect(inWrongField(title)).toBe(wrong));

  it('stays fast on a long text without spaces', () => {
    const started = performance.now();
    inWrongField({ en: '!'.repeat(200_000) });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('reads the base text as English unless it only repeats the Arabic', () => {
    expect(languageFields('Prayer', undefined)).toEqual({ en: 'Prayer', ar: '' });
    expect(languageFields('الصلاة', { ar: 'الصلاة' })).toEqual({ en: '', ar: 'الصلاة' });
    expect(languageFields('Old', { en: 'New', ar: 'جديد' })).toEqual({ en: 'New', ar: 'جديد' });
  });
});

describe('tokens', () => {
  it('fills {n} {filename} {title} {channel} per language, never mixing languages', () => {
    const rows = previewRename(files, {
      rule: { kind: 'pattern', pattern: '{channel} {n}: {filename} ({title})' },
      languages: ['en', 'ar'],
    });
    const en = rows.filter((r) => r.language === 'en').map((r) => r.after);
    const ar = rows.filter((r) => r.language === 'ar').map((r) => r.after);
    expect(en).toEqual([
      'Noor 1: Tafsir Al-Fatiha.part1 (clip-one)',
      'Noor 2: Tafsir Al-Fatiha.part2 (clip-two)',
      'Noor 3: noext (clip-three)',
    ]);
    // {title} in the Arabic field is the Arabic title only: no Arabic title, the row is skipped (never borrowed)
    expect(ar).toEqual(['', 'نور ٢: Tafsir Al-Fatiha.part2 (درس)', '']);
  });

  it('leaves unknown tokens as typed', () => {
    const [row] = previewRename([files[0]], { rule: { kind: 'pattern', pattern: '{n} {unknown}' }, languages: ['en'] });
    expect(row.after).toBe('1 {unknown}');
  });

  it('strips only the last extension', () => {
    expect(stripExtension('a.b.mp4')).toBe('a.b');
    expect(stripExtension('.hidden')).toBe('.hidden');
    expect(stripExtension('plain')).toBe('plain');
  });

  it('formats {date} in the field language with Latin digits unless Arabic-Indic is chosen', () => {
    expect(formatTokenDate('2026-03-01T10:00:00Z', 'en')).toBe('1 March 2026');
    const latin = formatTokenDate('2026-03-01T10:00:00Z', 'ar');
    expect(latin).toMatch(/2026/);
    expect(latin).toMatch(/مارس/);
    const indic = formatTokenDate('2026-03-01T10:00:00Z', 'ar', 'arabic-indic');
    expect(indic).toMatch(/٢٠٢٦/);
    expect(formatTokenDate(null, 'en')).toBe('');
    expect(formatTokenDate('not a date', 'en')).toBe('');
  });
});

describe('numbering', () => {
  it('starts, steps and pads as asked', () => {
    expect(formatNumber(0, { start: 1, pad: 3 })).toBe('001');
    expect(formatNumber(4, { start: 10, step: 5, pad: 2 })).toBe('30');
    expect(formatNumber(0, { start: -2, pad: 2 })).toBe('-02');
  });

  it('skips excluded rows without spending a number', () => {
    const rows = previewRename(files, { rule: { kind: 'pattern', pattern: 'Lesson {n}', pad: 2 }, languages: ['en'], excluded: ['b'] });
    expect(rows.map((r) => [r.id, r.after, r.excluded])).toEqual([
      ['a', 'Lesson 01', false],
      ['b', 'clip-two', true],
      ['c', 'Lesson 02', false],
    ]);
  });

  it('uses Arabic-Indic digits in the Arabic field, unless 0–9 is picked, and never in English', () => {
    const plain = previewRename(files, { rule: { kind: 'pattern', pattern: 'درس {n}' }, languages: ['ar', 'en'], arabicDigits: 'latin' });
    expect(plain.find((r) => r.language === 'ar')?.after).toBe('درس 1');
    const indic = previewRename(files, { rule: { kind: 'pattern', pattern: 'درس {n}', start: 10 }, languages: ['ar', 'en'] });
    expect(indic.filter((r) => r.language === 'ar').map((r) => r.after)).toEqual(['درس ١٠', 'درس ١١', 'درس ١٢']);
    expect(indic.find((r) => r.language === 'en')?.after).toBe('درس 10');
  });
});

describe('other modes', () => {
  it('replaces plain text, every occurrence, with an optional ignore-case', () => {
    expect(replaceText('a.b.a', '.', '-')).toBe('a-b-a');
    expect(replaceText('Clip clip CLIP', 'clip', 'Part')).toBe('Clip Part CLIP');
    expect(replaceText('Clip clip CLIP', 'clip', 'Part', true)).toBe('Part Part Part');
    expect(replaceText('cost', 'cost', '$1')).toBe('$1');
  });

  it('adds a prefix and suffix', () => {
    const [row] = previewRename([files[1]], { rule: { kind: 'affix', prefix: 'سلسلة: ', suffix: ' (١)' }, languages: ['ar'] });
    expect(row.after).toBe('سلسلة: درس (١)');
  });

  it('changes case and leaves Arabic as it is', () => {
    expect(changeCase('the life OF the prophet', 'title', 'en')).toBe('The Life Of The Prophet');
    expect(changeCase('THE LIFE', 'sentence', 'en')).toBe('The life');
    expect(changeCase('درس الفقه', 'upper', 'ar')).toBe('درس الفقه');
  });

  it('normalizes nothing: diacritics, spacing and composed forms are kept', () => {
    const subject: RenameSubject = { id: 'x', title: { ar: 'الْفِقْهُ  ' } };
    const [row] = previewRename([subject], { rule: { kind: 'affix', prefix: '' }, languages: ['ar'] });
    expect(row.after).toBe('الْفِقْهُ  ');
    expect(row.changed).toBe(false);
  });
});

describe('problems', () => {
  it('flags empty, too long and duplicate results and keeps them out of the write', () => {
    const subjects: RenameSubject[] = [
      { id: '1', title: { en: 'A' } },
      { id: '2', title: { en: 'B' } },
      { id: '3', title: { en: 'C' } },
      { id: '4', title: { en: 'x'.repeat(VIDEO_TITLE_MAX) } },
    ];
    const rows = previewRename(subjects, { rule: { kind: 'replace', find: 'A', replace: '' }, languages: ['en'] });
    expect(rows[0].problems).toEqual(['empty']);

    const dup = previewRename(subjects.slice(0, 3), { rule: { kind: 'pattern', pattern: 'Same' }, languages: ['en'] });
    expect(dup.every((r) => r.problems.includes('duplicate'))).toBe(true);

    const long = previewRename([subjects[3]], { rule: { kind: 'affix', suffix: '!' }, languages: ['en'] });
    expect(long[0].problems).toEqual(['too_long']);

    expect(renamedTitles([...rows, ...long])).toEqual({});
    // Duplicates are a warning: they still apply
    expect(Object.keys(renamedTitles(dup))).toEqual(['1', '2', '3']);
    expect(renameSummary(dup)).toEqual({ applies: 3, blocked: 0, duplicates: 3, unchanged: 0, excluded: 0, skipped: 0 });
  });

  it('judges duplicates per language, ignoring case and outer spaces only', () => {
    const subjects: RenameSubject[] = [
      { id: '1', title: { en: 'Lesson', ar: 'درس' } },
      { id: '2', title: { en: 'lesson ', ar: 'دَرس' } },
    ];
    const rows = previewRename(subjects, { rule: { kind: 'affix', prefix: '' }, languages: ['en', 'ar'] });
    expect(rows.filter((r) => r.language === 'en').every((r) => r.problems.includes('duplicate'))).toBe(true);
    // A diacritic makes a different title (nothing normalized)
    expect(rows.filter((r) => r.language === 'ar').some((r) => r.problems.includes('duplicate'))).toBe(false);
  });

  it('takes a 150-character result in both languages without a problem', () => {
    const subject: RenameSubject = { id: 'a', title: { en: 'x'.repeat(149), ar: 'س'.repeat(149) } };
    const rows = previewRename([subject], { rule: { kind: 'affix', suffix: '!' }, languages: ['en', 'ar'] });
    expect(rows.map((r) => [charCount(r.after), r.problems])).toEqual([[150, []], [150, []]]);
  });

  it('counts characters by code point', () => {
    expect(charCount('😀a')).toBe(2);
    const subject: RenameSubject = { id: 'e', title: { en: '😀'.repeat(VIDEO_TITLE_MAX) } };
    const [row] = previewRename([subject], { rule: { kind: 'case', mode: 'upper' }, languages: ['en'] });
    expect(row.problems).toEqual([]);
  });
});

describe('descriptions and schedules', () => {
  it('appends, prepends and replaces', () => {
    expect(applyTextEdit('Body', { mode: 'append', text: 'Footer' })).toBe('Body\n\nFooter');
    expect(applyTextEdit('Body', { mode: 'prepend', text: 'Intro' })).toBe('Intro\n\nBody');
    expect(applyTextEdit('', { mode: 'append', text: 'Only' })).toBe('Only');
    expect(applyTextEdit('Body', { mode: 'replace', text: '' })).toBe('');
  });

  it('staggers publish times by hours or calendar days', () => {
    expect(staggeredTimes('2026-12-01T18:00:00Z', 3, 6, 'hours')).toEqual([
      '2026-12-01T18:00:00.000Z', '2026-12-02T00:00:00.000Z', '2026-12-02T06:00:00.000Z',
    ]);
    expect(staggeredTimes('2026-12-01T18:00:00Z', 2, 0)).toEqual(['2026-12-01T18:00:00.000Z', '2026-12-01T18:00:00.000Z']);
    expect(staggeredTimes('bad', 2, 1)).toEqual([]);
    expect(staggeredTimes('2026-12-01T18:00:00Z', 2, 1, 'days')).toHaveLength(2);
  });
});

describe('English and Arabic in one pass, each with its own rule', () => {
  const pair: RenameSubject[] = [
    { id: 'a', title: { en: 'Fiqh class one', ar: 'درس الفقه الأول' } },
    { id: 'b', title: { en: 'Fiqh class two', ar: 'درس الفقه الثاني' } },
    { id: 'c', title: { en: 'Fiqh class three', ar: 'درس الفقه الثالث' } },
  ];

  it('gives each video the same {n} in both languages, with Arabic-Indic digits only in Arabic', () => {
    const rows = previewRename(pair, {
      rule: { kind: 'pattern', pattern: 'Lesson {n}' },
      rules: { en: { kind: 'pattern', pattern: 'Lesson {n}', start: 5, pad: 2 }, ar: { kind: 'pattern', pattern: 'الدرس {n}', start: 5, pad: 2 } },
      languages: ['en', 'ar'],
      arabicDigits: 'arabic-indic',
      excluded: ['b'],
    });
    const byLang = (lang: 'en' | 'ar') => rows.filter((r) => r.language === lang).map((r) => [r.id, r.after]);
    expect(byLang('en')).toEqual([['a', 'Lesson 05'], ['b', 'Fiqh class two'], ['c', 'Lesson 06']]);
    expect(byLang('ar')).toEqual([['a', 'الدرس ٠٥'], ['b', 'درس الفقه الثاني'], ['c', 'الدرس ٠٦']]);
  });

  it('finds and replaces, and adds prefixes, per language', () => {
    const rows = previewRename(pair, {
      rule: { kind: 'case', mode: 'upper' },
      rules: { en: { kind: 'replace', find: 'fiqh class', replace: 'Fiqh Lesson', ignoreCase: true }, ar: { kind: 'affix', prefix: 'سلسلة: ' } },
      languages: ['en', 'ar'],
    });
    expect(rows.filter((r) => r.language === 'en').map((r) => r.after)).toEqual(['Fiqh Lesson one', 'Fiqh Lesson two', 'Fiqh Lesson three']);
    expect(rows.filter((r) => r.language === 'ar').map((r) => r.after)).toEqual(['سلسلة: درس الفقه الأول', 'سلسلة: درس الفقه الثاني', 'سلسلة: درس الفقه الثالث']);
  });

  it('changes only the ticked language', () => {
    const rows = previewRename(pair, { rule: { kind: 'pattern', pattern: 'X' }, rules: { ar: { kind: 'pattern', pattern: 'الدرس {n}' } }, languages: ['ar'] });
    expect(rows.every((r) => r.language === 'ar')).toBe(true);
    expect(renamedTitles(rows)).toEqual({ a: { ar: 'الدرس ١' }, b: { ar: 'الدرس ٢' }, c: { ar: 'الدرس ٣' } });
  });
});

describe('empty source values', () => {
  const mixed: RenameSubject[] = [
    { id: 'a', title: { en: 'Intro', ar: 'مقدمة' }, channel: { en: 'Noor', ar: 'نور' } },
    { id: 'b', title: { en: 'Seerah', ar: '' } },
    { id: 'c', title: { en: '', ar: 'فقه' } },
  ];

  it('skips a language whose {title} is empty, in Arabic and in English, keeping the numbers aligned', () => {
    const rows = previewRename(mixed, {
      rule: { kind: 'pattern', pattern: 'Series {n}: {title}' },
      rules: { en: { kind: 'pattern', pattern: 'Series {n}: {title}' }, ar: { kind: 'pattern', pattern: 'سلسلة {n}: {title}' } },
      languages: ['en', 'ar'],
    });
    const cell = (id: string, lang: 'en' | 'ar') => rows.find((r) => r.id === id && r.language === lang)!;
    expect(cell('b', 'ar')).toMatchObject({ skipped: 'no_title', changed: false, after: '', problems: [] });
    expect(cell('c', 'en')).toMatchObject({ skipped: 'no_title', changed: false });
    expect(cell('b', 'en').after).toBe('Series 2: Seerah');
    expect(cell('c', 'ar').after).toBe('سلسلة ٣: فقه');
    expect(renamedTitles(rows)).toEqual({ a: { en: 'Series 1: Intro', ar: 'سلسلة ١: مقدمة' }, b: { en: 'Series 2: Seerah' }, c: { ar: 'سلسلة ٣: فقه' } });
    expect(renameSummary(rows)).toEqual({ applies: 4, blocked: 0, duplicates: 0, unchanged: 0, excluded: 0, skipped: 2 });
  });

  it('drops the separators left by any other token that comes out empty', () => {
    const rows = previewRename(mixed, { rule: { kind: 'pattern', pattern: '{channel} – Lesson {n}' }, languages: ['en'] });
    expect(rows.map((r) => r.after)).toEqual(['Noor – Lesson 1', 'Lesson 2', 'Lesson 3']);
    const tail = previewRename([{ id: 'x', title: { en: 'A' } }], { rule: { kind: 'pattern', pattern: 'Lesson {n} – {filename}' }, languages: ['en'] });
    expect(tail[0].after).toBe('Lesson 1');
  });

  it('tidies only what the empty token left, never the text the creator typed', () => {
    const E = '\u0000';
    expect(tidyEmptyTokens(`A – ${E} – B`)).toBe('A – B');
    expect(tidyEmptyTokens(`${E}: Title`)).toBe('Title');
    expect(tidyEmptyTokens(`Lesson 1 (${E})`)).toBe('Lesson 1');
    expect(tidyEmptyTokens(`الدرس ١ – ${E}`)).toBe('الدرس ١');
    expect(tidyEmptyTokens('A – – B (x)')).toBe('A – – B (x)');
  });

  it('keeps a hostile subject id as a plain key (prototype pollution)', () => {
    const row = { id: '__proto__', language: 'en' as const, before: 'a', after: 'b', excluded: false, changed: true, problems: [] };
    const out = renamedTitles([row, { ...row, id: 'constructor' }]);
    expect(Object.keys(out).sort()).toEqual(['__proto__', 'constructor']);
    expect(out['__proto__']).toEqual({ en: 'b' });
    expect(({} as Record<string, unknown>).en).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('en');
    // Plain objects: a Next server action refuses null-prototype ones
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(out['constructor'])).toBe(Object.prototype);
  });
});

describe('remove file extension', () => {
  it('removes every known video and audio extension, case-insensitively', () => {
    const expected = [
      'mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v', 'wmv', 'flv', 'mpg', 'mpeg', 'ts', '3gp',
      'mp3', 'm4a', 'wav', 'aac', 'ogg', 'opus', 'flac', 'wma',
    ];
    for (const ext of expected) {
      expect(TITLE_FILE_EXTENSIONS).toContain(ext);
      expect(removeFileExtension(`Lesson 3.${ext}`)).toBe('Lesson 3');
      expect(removeFileExtension(`Lesson 3.${ext.toUpperCase()}`)).toBe('Lesson 3');
      expect(removeFileExtension(`درس ٣.${ext}`)).toBe('درس ٣');
    }
    expect(removeFileExtension('Lesson 3.MkV')).toBe('Lesson 3');
  });

  it('strips optional spaces around the extension and repeated known extensions', () => {
    expect(removeFileExtension('Lesson 3.mp4   ')).toBe('Lesson 3');
    expect(removeFileExtension('Lesson 3 .mp4')).toBe('Lesson 3');
    expect(removeFileExtension('Lesson 3 .mp4  ')).toBe('Lesson 3');
    expect(removeFileExtension('درس ٣ .mkv ')).toBe('درس ٣');
    expect(removeFileExtension('Lesson 3.mp4.mp4')).toBe('Lesson 3');
    expect(removeFileExtension('Lesson 3.mkv.MP4 ')).toBe('Lesson 3');
    expect(removeFileExtension('Lesson 3 .mp4 .mkv ')).toBe('Lesson 3');
    expect(removeFileExtension('Lesson 3.final.mp4')).toBe('Lesson 3.final');
    expect(removeFileExtension('Vol. 2.mp4')).toBe('Vol. 2');
    expect(removeFileExtension('1.5.mkv')).toBe('1.5');
    expect(removeFileExtension('ج. ١.MP4')).toBe('ج. ١');
  });

  it('never touches dots inside text, unknown suffixes, or extension-only strings', () => {
    const untouched = [
      'Vol. 2',
      '1.5',
      'ج. ١',
      'Dr. Ahmad',
      'Lesson 3.',
      'Lesson 3.xyz',
      'Lesson 3.txt',
      'Lesson 3.mp4.xyz',
      'Lesson 3.mp4 (HD)',
      'Lesson 3 mp4',
      'Lesson 3.mp40',
      '.mp4',
      '  .mp4  ',
      '.mp4.mp4',
      '',
      'الْفِقْهُ  ',
    ];
    for (const title of untouched) {
      expect(removeFileExtension(title)).toBe(title);
    }
  });

  it('runs per language independently in previewRename, counts changes, skips empty titles, and flags duplicates', () => {
    const subjects: RenameSubject[] = [
      { id: '1', title: { en: 'Lesson 3.mp4', ar: 'درس ٣.mkv' } },
      { id: '2', title: { en: 'Vol. 2', ar: 'ج. ١' } },
      { id: '3', title: { en: 'Lesson 3.MOV', ar: '' } },
      { id: '4', title: { en: 'Clip.mp4.mp4 ', ar: 'مقطع.xyz' } },
    ];
    const rows = previewRename(subjects, {
      rule: { kind: 'remove-extension' },
      languages: ['en', 'ar'],
    });
    const cell = (id: string, lang: 'en' | 'ar') => rows.find((r) => r.id === id && r.language === lang)!;

    expect(cell('1', 'en')).toMatchObject({ before: 'Lesson 3.mp4', after: 'Lesson 3', changed: true, problems: ['duplicate'] });
    expect(cell('1', 'ar')).toMatchObject({ before: 'درس ٣.mkv', after: 'درس ٣', changed: true, problems: [] });
    expect(cell('2', 'en')).toMatchObject({ before: 'Vol. 2', after: 'Vol. 2', changed: false, problems: [] });
    expect(cell('2', 'ar')).toMatchObject({ before: 'ج. ١', after: 'ج. ١', changed: false, problems: [] });
    expect(cell('3', 'en')).toMatchObject({ before: 'Lesson 3.MOV', after: 'Lesson 3', changed: true, problems: ['duplicate'] });
    expect(cell('3', 'ar')).toMatchObject({ before: '', after: '', changed: false, skipped: 'no_title', problems: [] });
    expect(cell('4', 'en')).toMatchObject({ before: 'Clip.mp4.mp4 ', after: 'Clip', changed: true, problems: [] });
    expect(cell('4', 'ar')).toMatchObject({ before: 'مقطع.xyz', after: 'مقطع.xyz', changed: false, problems: [] });

    expect(renamedTitles(rows)).toEqual({
      '1': { en: 'Lesson 3', ar: 'درس ٣' },
      '3': { en: 'Lesson 3' },
      '4': { en: 'Clip' },
    });
    expect(renameSummary(rows)).toEqual({ applies: 4, blocked: 0, duplicates: 2, unchanged: 3, excluded: 0, skipped: 1 });
    expect(renameSubjectSummary(rows)).toEqual({
      videos: 3,
      titles: 4,
      unchangedVideos: 1,
      excludedVideos: 0,
      blocked: 0,
      duplicates: 2,
      skipped: 1,
    });
  });

  it('counts videos vs titles in renameSubjectSummary when 5 videos change across 6 titles', () => {
    const subjects: RenameSubject[] = [
      { id: '1', title: { en: 'A.mp4', ar: 'أ.mkv' } },
      { id: '2', title: { en: 'B.mp4', ar: 'ب' } },
      { id: '3', title: { en: 'C.mp4', ar: 'ج' } },
      { id: '4', title: { en: 'D.mp4', ar: 'د' } },
      { id: '5', title: { en: 'E.mp4', ar: 'هـ' } },
    ];
    const rows = previewRename(subjects, { rule: { kind: 'remove-extension' }, languages: ['en', 'ar'] });
    expect(renameSubjectSummary(rows)).toEqual({
      videos: 5,
      titles: 6,
      unchangedVideos: 0,
      excludedVideos: 0,
      blocked: 0,
      duplicates: 0,
      skipped: 0,
    });
  });
});
