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

/** ٠–٩ for 0–9, as an Arabic title shows them. */
const eastern = (text: string) => text.replace(/[0-9]/g, (d) => '٠١٢٣٤٥٦٧٨٩'[Number(d)]);

describe('digits of the field', () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date(2026, 10, 20, 15, 4, 5)));
  afterEach(() => jest.useRealTimers());

  it('writes ٠–٩ in Arabic fields and 0–9 in English ones', () => {
    const text = '{{date}} | {{datetime}} | {{time}} | {{year}}-{{month}}-{{day}} | {{hijri_date}} | {{hijri_year}} | {{upload_date}} | {{video_duration}}';
    const out = fillAll(text, { uploadDate: '11/20/2026', videoDuration: '45:30' });
    const english = out.titleLocalized!.en!.replace(' (en)', '');
    expect(english).toMatch(/^11\/20\/2026 \| .*2026-11-20 \| 10\/6\/1448 \| 1448 \| 11\/20\/2026 \| 45:30$/);
    expect(english).not.toMatch(/[٠-٩]/);
    expect(out.titleLocalized!.ar).toBe(eastern(english));
    expect(out.descriptionLocalized!.ar).toBe(eastern(english));
  });

  it('keeps what a person typed as typed', () => {
    const out = fillAll('{{episode}} {{ayah}} {{video_title}}', { episode: '12', ayah: '1-7', videoTitle: 'Lesson 3' });
    expect(out.titleLocalized!.ar).toBe('12 1-7 Lesson 3');
  });
});

// The same names and outcomes as Studio for desktop (UploadParityTests.cs, AlUmmahNowDesktop#250).
describe('values in the language of the field', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([
    ['2026-06-16', 'Muharram', 'محرم'],
    ['2026-07-15', 'Safar', 'صفر'],
    ['2026-08-15', 'Rabi al-Awwal', 'ربيع الأول'],
    ['2026-09-15', 'Rabi al-Thani', 'ربيع الثاني'],
    ['2026-10-15', 'Jumada al-Awwal', 'جمادى الأولى'],
    ['2026-11-15', 'Jumada al-Thani', 'جمادى الثانية'],
    ['2026-01-15', 'Rajab', 'رجب'],
    ['2026-02-15', 'Shaban', 'شعبان'],
    ['2026-03-01', 'Ramadan', 'رمضان'],
    ['2026-04-15', 'Shawwal', 'شوال'],
    ['2026-05-15', 'Dhul-Qadah', 'ذو القعدة'],
    ['2026-06-15', 'Dhul-Hijjah', 'ذو الحجة'],
  ])('%s is in "%s" in English and «%s» in Arabic', (day, english, arabic) => {
    jest.setSystemTime(new Date(`${day}T12:00:00`));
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
    expect([plain.title, plain.description]).toEqual(['Tuesday Jumada al-Awwal', 'Tuesday Jumada al-Awwal']);

    // TemplateEditorModal stores an Arabic-only title in `title` too
    const arabicOnly = { en: '', ar: text };
    const arabic = processTemplateVariables(template(text, text, { titleLocalized: arabicOnly, descriptionLocalized: arabicOnly }), {});
    expect([arabic.title, arabic.description]).toEqual(['الثلاثاء جمادى الأولى', 'الثلاثاء جمادى الأولى']);
  });

  it("uses the channel's name in each language, else its default name", () => {
    const names = { channelName: 'Noor', channelNameLocalized: { en: 'Noor Channel', ar: 'قناة النور' } };
    expect(fillAll('{{channel_name}}', names).titleLocalized).toEqual({ en: 'Noor Channel (en)', ar: 'قناة النور' });
    expect(fillAll('{{channel_name}}', { channelName: 'Noor' }).titleLocalized).toEqual({ en: 'Noor (en)', ar: 'Noor' });
  });
});

// The same table as Studio for desktop (UploadParityTests.cs): change both together.
describe('Hijri variables', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([
    // The turn of a year
    ['2025-06-25', '29/12/1446', 'Dhul-Hijjah', 'ذو الحجة'],
    ['2025-06-26', '1/1/1447', 'Muharram', 'محرم'],
    // Ramadan starts and ends, in months that are not the ninth
    ['2026-02-17', '29/8/1447', 'Shaban', 'شعبان'],
    ['2026-02-18', '1/9/1447', 'Ramadan', 'رمضان'],
    ['2026-03-01', '12/9/1447', 'Ramadan', 'رمضان'],
    ['2026-03-19', '30/9/1447', 'Ramadan', 'رمضان'],
    ['2026-03-20', '1/10/1447', 'Shawwal', 'شوال'],
    // The turn of a year after a month of 29 days, and after one of 30
    ['2026-06-15', '29/12/1447', 'Dhul-Hijjah', 'ذو الحجة'],
    ['2026-06-16', '1/1/1448', 'Muharram', 'محرم'],
    ['2027-06-05', '30/12/1448', 'Dhul-Hijjah', 'ذو الحجة'],
    ['2027-06-06', '1/1/1449', 'Muharram', 'محرم'],
    ['2028-02-29', '4/10/1449', 'Shawwal', 'شوال'],
    // From 2029 a browser's own calendar can be a day away from the website's and the desktop's
    ['2030-05-03', '1/1/1452', 'Muharram', 'محرم'],
    // The last day of the published table
    ['2077-11-16', '30/12/1500', 'Dhul-Hijjah', 'ذو الحجة'],
  ])('%s is %s, "%s" / «%s», all day long', (day, date, english, arabic) => {
    const text = '{{hijri_date}} {{hijri_year}} {{hijri_month}} {{islamic_month}}';
    const year = date.split('/')[2];
    for (const time of ['00:00:00', '12:00:00', '23:59:59']) {
      jest.setSystemTime(new Date(`${day}T${time}`));
      const out = fillAll(text);
      expect(out.titleLocalized).toEqual({
        en: `${date} ${year} ${english} ${english} (en)`,
        ar: `${eastern(date)} ${eastern(year)} ${arabic} ${arabic}`,
      });
      // The Gregorian variables are of the same day
      expect(fillAll('{{year}}-{{month}}-{{day}}').title).toBe(day);
    }
  });

  it('are left out on a day the calendar does not cover, never guessed', () => {
    jest.setSystemTime(new Date(2077, 10, 17, 12));
    expect(fillAll('Talk {{hijri_date}} {{hijri_year}} {{hijri_month}} {{islamic_month}} {{year}}').title).toBe('Talk 2077');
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
