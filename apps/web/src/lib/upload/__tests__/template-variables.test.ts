/**
 * Upload template variables are replaced as plain text: no regex is built from
 * a key (CodeQL js/incomplete-sanitization), and replacement patterns in a
 * value ('$&', '$1', '$$') are inserted as typed.
 */
import type { UploadTemplate } from '@al-ummah/shared-types';
import { processTemplateVariables, type VariableContext } from '../template-variables';

function template(title: string, description = '', localized: Partial<UploadTemplate['template']> = {}): UploadTemplate {
  return {
    id: 't1', userId: 'u1', name: 'T', isDefault: false, isActive: true,
    template: { title, description, ...localized },
    createdAt: '', updatedAt: '', usageCount: 0,
  } as unknown as UploadTemplate;
}

describe('processTemplateVariables', () => {
  it('replaces every occurrence of a variable', () => {
    const out = processTemplateVariables(template('{{series_name}} {{episode}} — {{series_name}}'), { seriesName: 'Seerah', episode: '3' });
    expect(out.title).toBe('Seerah 3 — Seerah');
  });

  it('inserts values with replacement patterns literally', () => {
    const out = processTemplateVariables(template('{{channel_name}}: {{episode}}'), { channelName: 'Noor $& $1 $$', episode: "$` $'" });
    expect(out.title).toBe("Noor $& $1 $$: $` $'");
  });

  it('leaves text without variables and unknown variables alone', () => {
    const out = processTemplateVariables(template('a.b*c {{unknown}} \\d+'), {});
    expect(out.title).toBe('a.b*c {{unknown}} \\d+');
  });
});

/** One text in every field of a template that has both languages. */
function fillAll(text: string, context: VariableContext = {}) {
  return processTemplateVariables(template(text, text, {
    titleLocalized: { en: `${text} (en)`, ar: text },
    descriptionLocalized: { en: `${text} (en)`, ar: text },
  }), context);
}

// The same names and outcomes as Studio for desktop (UploadParityTests.cs, AlUmmahNowDesktop#250).
describe('values in the language of the field', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([
    [1, 'Muharram', 'محرم'],
    [2, 'Safar', 'صفر'],
    [3, 'Rabi al-Awwal', 'ربيع الأول'],
    [4, 'Rabi al-Thani', 'ربيع الثاني'],
    [5, 'Jumada al-Awwal', 'جمادى الأولى'],
    [6, 'Jumada al-Thani', 'جمادى الثانية'],
    [7, 'Rajab', 'رجب'],
    [8, 'Shaban', 'شعبان'],
    [9, 'Ramadan', 'رمضان'],
    [10, 'Shawwal', 'شوال'],
    [11, 'Dhul-Qadah', 'ذو القعدة'],
    [12, 'Dhul-Hijjah', 'ذو الحجة'],
  ])('month %i is "%s" in English and «%s» in Arabic', (month, english, arabic) => {
    jest.setSystemTime(new Date(2026, month - 1, 1, 12));
    const out = fillAll('{{hijri_month}}/{{islamic_month}}');
    expect(out.titleLocalized).toEqual({ en: `${english}/${english} (en)`, ar: `${arabic}/${arabic}` });
    expect(out.descriptionLocalized).toEqual(out.titleLocalized);
  });

  it.each([
    [1, 'Sunday', 'الأحد'],
    [2, 'Monday', 'الاثنين'],
    [3, 'Tuesday', 'الثلاثاء'],
    [4, 'Wednesday', 'الأربعاء'],
    [5, 'Thursday', 'الخميس'],
    [6, 'Friday', 'الجمعة'],
    [7, 'Saturday', 'السبت'],
  ])('weekday of 2026-11-0%i is "%s" in English and «%s» in Arabic', (day, english, arabic) => {
    jest.setSystemTime(new Date(2026, 10, day, 12));
    const out = fillAll('{{weekday}}');
    expect(out.titleLocalized).toEqual({ en: `${english} (en)`, ar: arabic });
    expect(out.descriptionLocalized).toEqual(out.titleLocalized);
  });

  it('fills the plain fields in English, and in Arabic when they only repeat the Arabic text', () => {
    jest.setSystemTime(new Date(2026, 10, 10, 12));
    const text = '{{weekday}} {{hijri_month}}';
    const plain = processTemplateVariables(template(text, text), {});
    expect([plain.title, plain.description]).toEqual(['Tuesday Dhul-Qadah', 'Tuesday Dhul-Qadah']);

    // TemplateEditorModal stores an Arabic-only title in `title` too
    const arabicOnly = { en: '', ar: text };
    const arabic = processTemplateVariables(template(text, text, { titleLocalized: arabicOnly, descriptionLocalized: arabicOnly }), {});
    expect([arabic.title, arabic.description]).toEqual(['الثلاثاء ذو القعدة', 'الثلاثاء ذو القعدة']);
  });

  it("uses the channel's name in each language, else its default name", () => {
    const names = { channelName: 'Noor', channelNameLocalized: { en: 'Noor Channel', ar: 'قناة النور' } };
    expect(fillAll('{{channel_name}}', names).titleLocalized).toEqual({ en: 'Noor Channel (en)', ar: 'قناة النور' });
    expect(fillAll('{{channel_name}}', { channelName: 'Noor' }).titleLocalized).toEqual({ en: 'Noor (en)', ar: 'Noor' });
  });
});

describe('a variable with nothing to fill in', () => {
  it.each([
    ['Recorded at {{channel_name}} on Tuesday.', 'Recorded at on Tuesday.'],
    ['سُجّلت في {{channel_name}} يوم الثلاثاء.', 'سُجّلت في يوم الثلاثاء.'],
    ['A talk by {{uploader_name}}.', 'A talk by.'],
    ['حديث {{uploader_name}}، الجزء الأول', 'حديث، الجزء الأول'],
    ['{{channel_name}} - Part 1', '- Part 1'],
    ['Talk {{channel_name}} - more', 'Talk - more'],
    ['Talk - {{channel_name}}', 'Talk -'],
    ['({{channel_name}} Talk)', '(Talk)'],
    ['Line\n{{channel_name}} next', 'Line\nnext'],
    ['a {{surah}} {{surah}} {{ayah}} b', 'a b'],
    ['a{{surah}}b', 'ab'],
    ['one  two', 'one  two'],
  ])('%j becomes %j', (text, expected) => {
    expect(processTemplateVariables(template(text), {}).title).toBe(expected);
  });

  it('counts an input of only spaces as empty and trims the others', () => {
    expect(processTemplateVariables(template('Seerah {{part}} – {{episode}}.'), { part: '  ', episode: ' 4 ' }).title).toBe('Seerah – 4.');
  });
});
