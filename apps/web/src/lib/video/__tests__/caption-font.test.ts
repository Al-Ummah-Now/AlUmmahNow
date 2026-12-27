/** Caption style's font with vowel marks: what the cues become, and the choice in the dialog (lib/video/caption-font.ts). */
import { VOWEL_MARKS_CLASS, addVowelMarksFont, setVowelMarks } from '../caption-font';
import { AR_TRANSLATIONS, EN_TRANSLATIONS } from '../i18n/translations';

const wrap = (text: string) => `<c.${VOWEL_MARKS_CLASS}>${text}</c>`;
const track = (language: string, ...texts: string[]) => ({ language, mode: 'showing', kind: 'subtitles', cues: texts.map((text) => ({ text })), activeCues: [] });
const texts = (t: { cues: { text: string }[] }) => t.cues.map((cue) => cue.text);

describe('setVowelMarks', () => {
  const verse = '﴿قُلْ هُوَ ٱللَّهُ أَحَدٌ﴾ (الإخلاص ١)';

  test('wraps Arabic words, never Quran text, and gives the text back', () => {
    const t = track('ar', 'أهلا بكم', `قال تعالى: ${verse}\nالمصدر: مؤسسة القرآن`);
    setVowelMarks(t, true);
    // The credit line becomes the player's link, as without the font
    expect(texts(t)).toEqual([wrap('أهلا بكم'), `${wrap('قال تعالى:')} ${verse}`]);
    setVowelMarks(t, true);
    expect(texts(t)[0]).toBe(wrap('أهلا بكم'));
    setVowelMarks(t, false);
    expect(texts(t)).toEqual(['أهلا بكم', `قال تعالى: ${verse}`]);
  });

  test('a credited verse without brackets stays as it is', () => {
    const t = track('ar', 'قل هو الله أحد\nالمصدر: مؤسسة القرآن');
    setVowelMarks(t, true);
    expect(texts(t)).toEqual(['قل هو الله أحد']);
  });

  test('cues that load later are wrapped too', () => {
    const t = track('ar', 'أهلا بكم');
    setVowelMarks(t, true);
    t.cues.push({ text: 'شكرا لكم' });
    setVowelMarks(t, true);
    expect(texts(t)).toEqual([wrap('أهلا بكم'), wrap('شكرا لكم')]);
  });

  test('a track that loads again is wrapped again', () => {
    const t = track('ar', 'أهلا بكم');
    setVowelMarks(t, true);
    t.cues = [{ text: 'أهلا بكم' }];
    setVowelMarks(t, true);
    expect(texts(t)).toEqual([wrap('أهلا بكم')]);
  });

  test('other languages are left alone', () => {
    const t = track('fa', 'سلام');
    setVowelMarks(t, true);
    expect(texts(t)).toEqual(['سلام']);
  });
});

describe.each([['en', EN_TRANSLATIONS], ['ar', AR_TRANSLATIONS]] as const)('the choice in Caption style, %s', (_lang, translations) => {
  function setup(saved?: string) {
    document.body.innerHTML = '<div id="s"><fieldset class="vjs-font-family"><select><option value="proportionalSansSerif"></option><option value="casual"></option></select></fieldset><button class="vjs-default-button"></button></div>';
    const el = document.getElementById('s')!;
    const select = el.querySelector('select')!;
    const closed: (() => void)[] = [];
    const settings = {
      el: () => el,
      on: (_e: string, fn: () => void) => closed.push(fn),
      restoreSettings: () => { if (saved) select.value = saved; },
      saveSettings: jest.fn(),
      updateDisplay: jest.fn(),
    };
    const draw = jest.fn();
    const display = { updateDisplay: jest.fn(), updateForTrack: draw as (tracks: unknown) => void };
    const load = jest.fn().mockResolvedValue([]);
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } });
    addVowelMarksFont({ getChild: (n: string) => (n === 'textTrackSettings' ? settings : display), textTracks: () => [], on: () => undefined }, translations.chrome.captionFonts);
    return { el, select, settings, display, draw, load, close: () => closed.forEach((fn) => fn()) };
  }
  const hint = (el: HTMLElement) => el.querySelector<HTMLElement>('.vjs-fanous-caption-hint')!;

  test('is second, described by its line, and off until picked', () => {
    const { el, select, display, load } = setup();
    expect(select.options[1]!.textContent).toBe(translations.chrome.captionFonts.vowelMarks);
    expect(select.value).toBe('proportionalSansSerif');
    expect(hint(el).hidden).toBe(true);
    display.updateForTrack(track('ar', 'أهلا'));
    expect(load).not.toHaveBeenCalled();
    select.value = 'vowel-marks';
    select.dispatchEvent(new Event('change'));
    expect(hint(el).hidden).toBe(false);
    expect(hint(el).textContent).toBe(translations.chrome.captionFonts.vowelMarksHint);
    expect(select.getAttribute('aria-describedby')).toBe(hint(el).id);
  });

  test('a saved choice is back, wraps the cues before they are drawn, and loads the font once', () => {
    const { el, display, draw, load } = setup('vowel-marks');
    expect(hint(el).hidden).toBe(false);
    const t = track('ar', 'أهلا');
    draw.mockImplementation(() => expect(texts(t)).toEqual([wrap('أهلا')]));
    display.updateForTrack(t);
    display.updateForTrack([t]);
    expect(draw).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(1);
  });

  test('is saved however the dialog closes', () => {
    const { settings, close } = setup();
    close();
    expect(settings.saveSettings).toHaveBeenCalled();
  });
});
