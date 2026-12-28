/** The vowel marks option: what the cues become, and when its font is fetched (lib/video/caption-font.ts). */
import { addVowelMarks, setVowelMarks, VOWEL_MARKS_CLASS } from '../caption-font';
import { SAVED_STYLE_KEY, SAVED_VOWEL_MARKS_KEY } from '../caption-style';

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

  test('other languages are left alone, as in the apps', () => {
    for (const [language, text] of [['fa', 'سلام'], ['ur', 'شکریہ'], ['en', 'Say شكرا to him']] as const) {
      const t = track(language, text);
      setVowelMarks(t, true);
      expect(texts(t)).toEqual([text]);
    }
  });

  test('English words and digits in an Arabic line keep the chosen font', () => {
    const t = track('ar', 'شاهدوا <i>YouTube 2</i> معنا');
    setVowelMarks(t, true);
    expect(texts(t)).toEqual([`${wrap('شاهدوا')} <i>YouTube 2</i> ${wrap('معنا')}`]);
  });
});

describe('the option in Caption style', () => {
  function setup(saved: Record<string, string | undefined> = {}) {
    localStorage.clear();
    for (const [key, value] of Object.entries(saved)) localStorage.setItem(key, value!);
    const settings: { vowelMarks?: boolean } = {};
    const draw = jest.fn();
    const display = { updateDisplay: jest.fn(), updateForTrack: draw as (tracks: unknown) => void };
    const load = jest.fn().mockResolvedValue([]);
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } });
    addVowelMarks({ getChild: (n: string) => (n === 'textTrackSettings' ? settings : display), textTracks: () => [] });
    return { settings, display, draw, load };
  }

  test('is off, and its font not fetched until there is Arabic to draw', () => {
    const { settings, display, load } = setup();
    expect(settings.vowelMarks).toBe(false);
    display.updateForTrack(track('ar', 'أهلا'));
    settings.vowelMarks = true;
    for (const t of [track('en', 'Say شكرا'), track('fa', 'سلام'), track('ar', 'Welcome', '﴿قُلْ هُوَ﴾')]) display.updateForTrack(t);
    expect(load).not.toHaveBeenCalled();
    display.updateForTrack(track('ar', 'أهلا'));
    expect(load).toHaveBeenCalledTimes(1);
  });

  test.each([{ [SAVED_VOWEL_MARKS_KEY]: '1' }, { [SAVED_STYLE_KEY]: '{"fontFamily":"vowel-marks"}' }])('saved (%j), it wraps the cues before they are drawn, and loads the font once', (saved) => {
    const { display, draw, load } = setup(saved);
    const t = track('ar', 'أهلا');
    draw.mockImplementation(() => expect(texts(t)).toEqual([wrap('أهلا')]));
    display.updateForTrack(t);
    display.updateForTrack([t]);
    expect(draw).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
