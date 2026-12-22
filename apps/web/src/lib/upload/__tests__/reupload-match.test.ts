import { checkReuploadFile, fileStem, parseFileSize, reuploadLookFor, reuploadNameKey, reuploadSizeText, reuploadTitles } from '../reupload-match';

describe('reuploadNameKey', () => {
  it.each([
    ['  Friday   Khutbah — Part_1!  ', 'friday khutbah part 1'],
    ['FRIDAY-khutbah.part.1', 'friday khutbah part 1'],
    ['خُطْبَةُ الجُمُعَة', 'خطبه الجمعه'],
    ['خطـــبة الجمعة ١٢', 'خطبه الجمعه 12'],
    ['درس ۳', 'درس 3'],
    ['إيمان', 'ايمان'],
    ['آيات القرآن', 'ايات القران'],
    ['فتاوى', 'فتاوي'],
    ['مسؤول', 'مسوول'],
    ['ٱلرَّحْمَٰن', 'الرحمن'],
    ['', ''],
    [' ... ', ''],
  ])('keys %j as %j (as Desktop Studio does)', (text, expected) => {
    expect(reuploadNameKey(text)).toBe(expected);
  });
});

describe('fileStem', () => {
  it('drops the last extension and any folder', () => {
    expect(fileStem('seerah.ep11.mp4')).toBe('seerah.ep11');
    expect(fileStem('C:\\videos\\a.mov')).toBe('a');
    expect(fileStem('noext')).toBe('noext');
    expect(fileStem('.hidden')).toBe('.hidden');
  });
});

describe('reuploadLookFor', () => {
  it('names the original file, else the title, else nothing', () => {
    expect(reuploadLookFor({ fileName: 'seerah-ep11.mp4', title: 'Seerah 11' })).toEqual({ kind: 'file', text: 'seerah-ep11.mp4' });
    expect(reuploadLookFor({ fileName: '  ', title: ' Seerah 11 ' })).toEqual({ kind: 'title', text: 'Seerah 11' });
    expect(reuploadLookFor({ fileName: 'uploads/x/a.mp4' })).toEqual({ kind: 'file', text: 'a.mp4' });
    expect(reuploadLookFor({})).toBeNull();
  });
});

describe('checkReuploadFile', () => {
  it('passes the same file name, any extension, case or spacing', () => {
    expect(checkReuploadFile({ name: 'Seerah EP11.MOV', size: 5 }, { fileName: 'seerah-ep11.mp4' })).toEqual({ nameMatches: true, sizeMatches: null, warn: null });
  });

  it('passes a file named after the title in any language, Arabic written another way', () => {
    const expected = { title: 'Seerah 11', titleLocalized: { ar: 'خطبة الجمعة: الصبر' } };
    expect(checkReuploadFile({ name: 'خطبه الجمعه الصبر.mp4', size: 5 }, expected).warn).toBeNull();
  });

  it('warns on another name when no size vouches for it', () => {
    expect(checkReuploadFile({ name: 'holiday.mp4', size: 5 }, { fileName: 'seerah-ep11.mp4' })).toEqual({ nameMatches: false, sizeMatches: null, warn: 'name' });
  });

  it('trusts the same size over a renamed file', () => {
    expect(checkReuploadFile({ name: 'VID_0042.mp4', size: 5000 }, { fileName: 'seerah-ep11.mp4', fileSize: 5000 })).toEqual({ nameMatches: false, sizeMatches: true, warn: null });
  });

  it('warns on another size even when the name is the same', () => {
    expect(checkReuploadFile({ name: 'seerah-ep11.mp4', size: 4000 }, { fileName: 'seerah-ep11.mp4', fileSize: 5000 })).toEqual({ nameMatches: true, sizeMatches: false, warn: 'size' });
  });

  it('says nothing with nothing to compare', () => {
    expect(checkReuploadFile({ name: 'a.mp4', size: 1 }, {})).toEqual({ nameMatches: null, sizeMatches: null, warn: null });
    expect(checkReuploadFile({ name: 'a.mp4', size: 1 }, { fileSize: 0 }).sizeMatches).toBeNull();
  });
});

describe('parseFileSize', () => {
  it('takes only whole positive byte counts', () => {
    expect(parseFileSize('5000')).toBe(5000);
    expect(parseFileSize('0')).toBeUndefined();
    expect(parseFileSize('-1')).toBeUndefined();
    expect(parseFileSize('1e9')).toBeUndefined();
    expect(parseFileSize(null)).toBeUndefined();
    expect(parseFileSize('9'.repeat(20))).toBeUndefined();
  });
});

describe('reuploadTitles', () => {
  const both = { title: 'The Makkan years, episode 11', titleEn: 'The Makkan years, episode 11', titleAr: 'السيرة المكية، الحلقة ١١' };

  it('fills each box with its own language and names the video in the page language', () => {
    expect(reuploadTitles(both, 'ar')).toEqual({ en: 'The Makkan years, episode 11', ar: 'السيرة المكية، الحلقة ١١', shown: 'ar' });
    expect(reuploadTitles(both, 'en')).toEqual({ en: 'The Makkan years, episode 11', ar: 'السيرة المكية، الحلقة ١١', shown: 'en' });
  });

  it('names the video in the other language when the page language has no title', () => {
    expect(reuploadTitles({ titleEn: 'Talk' }, 'ar')).toEqual({ en: 'Talk', ar: '', shown: 'en' });
    expect(reuploadTitles({ titleAr: 'درس' }, 'en')).toEqual({ en: '', ar: 'درس', shown: 'ar' });
  });

  it('puts a main title alone in the box of its script, never an Arabic title under English', () => {
    expect(reuploadTitles({ title: 'السيرة المكية، الحلقة ١١' }, 'ar')).toEqual({ en: '', ar: 'السيرة المكية، الحلقة ١١', shown: 'ar' });
    expect(reuploadTitles({ title: 'السيرة المكية' }, 'en')).toEqual({ en: '', ar: 'السيرة المكية', shown: 'ar' });
    expect(reuploadTitles({ title: 'Seerah ep 11' }, 'ar')).toEqual({ en: 'Seerah ep 11', ar: '', shown: 'en' });
  });

  it('is null with no title at all', () => {
    expect(reuploadTitles({ title: '  ', titleEn: '', titleAr: null }, 'en')).toBeNull();
  });
});

describe('reuploadSizeText', () => {
  it('shows sizes the way Studio does: no trailing zeros, one decimal only when it counts', () => {
    expect(reuploadSizeText('en', 734003200)).toBe('700 MB');
    expect(reuploadSizeText('en', 641728512)).toBe('612 MB');
    expect(reuploadSizeText('en', Math.round(1.4 * 1024 ** 3))).toBe('1.4 GB');
    expect(reuploadSizeText('en', 2 * 1024 ** 3)).toBe('2 GB');
    expect(reuploadSizeText('ar', 734003200)).toBe('٧٠٠ ميغابايت');
    expect(reuploadSizeText('ar', Math.round(1.4 * 1024 ** 3))).toBe('١٫٤ غيغابايت');
  });
});
