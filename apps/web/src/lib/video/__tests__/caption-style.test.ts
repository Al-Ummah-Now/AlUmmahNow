/** Caption style's values both ways: ours, and Video.js's own form fields that hold and store them. */
import videojs from 'video.js';
import {
  applyCaptionStyle,
  CAPTION_COLORS,
  CAPTION_EDGES,
  CAPTION_FONTS,
  CAPTION_LOOKS,
  CAPTION_OPACITIES,
  CAPTION_SIZES,
  captionLook,
  captionStyleOf,
  lookOf,
  SAVED_STYLE_KEY,
  SAVED_VOWEL_MARKS_KEY,
  savedVowelMarks,
  saveVowelMarks,
  styleFromValues,
  TEXT_OPACITIES,
  USUAL_STYLE,
  valuesFromStyle,
  type CaptionSettingsStore,
  type CaptionStyle,
} from '../caption-style';
import { addVowelMarks } from '../caption-font';

const saved = () => JSON.parse(localStorage.getItem(SAVED_STYLE_KEY) ?? 'null');

/** Video.js's real settings component, as the player makes it */
function store() {
  document.body.innerHTML = '<video class="video-js"></video>';
  const player = videojs(document.querySelector('video')!, { persistTextTrackSettings: true } as never);
  const settings = (player as unknown as { getChild(n: string): CaptionSettingsStore & { el(): HTMLElement } }).getChild('textTrackSettings');
  addVowelMarks(player as unknown as Parameters<typeof addVowelMarks>[0]);
  return { player, settings };
}

beforeAll(() => {
  // jsdom has neither; Video.js asks for them when it draws captions and when it is disposed
  Object.defineProperty(window, 'CSS', { configurable: true, value: { supports: () => true } });
  HTMLMediaElement.prototype.load = () => undefined;
});
beforeEach(() => localStorage.clear());

test('every choice survives Video.js: set, read back, stored, and read again by the next player', () => {
  const each: Partial<CaptionStyle>[] = [
    ...CAPTION_SIZES.map((fontPercent) => ({ fontPercent })),
    ...CAPTION_FONTS.flatMap((fontFamily) => [false, true].map((vowelMarks) => ({ fontFamily, vowelMarks }))),
    ...CAPTION_EDGES.map((edgeStyle) => ({ edgeStyle })),
    ...CAPTION_COLORS.flatMap(([color]) => [{ color }, { backgroundColor: color }, { windowColor: color }]),
    ...TEXT_OPACITIES.map((textOpacity) => ({ textOpacity })),
    ...CAPTION_OPACITIES.flatMap((o) => [{ backgroundOpacity: o }, { windowOpacity: o }]),
  ];
  const { player, settings } = store();
  for (const part of each) {
    const style = { ...USUAL_STYLE, ...part };
    applyCaptionStyle(settings, style);
    expect(captionStyleOf(settings)).toEqual(style);
    expect(savedVowelMarks()).toBe(style.vowelMarks);
    expect(settings.getValues()).toEqual(valuesFromStyle(style));
    expect(saved()).toEqual(valuesFromStyle(style));
  }
  const last = { ...USUAL_STYLE, fontFamily: 'casual', vowelMarks: true, fontPercent: 3, edgeStyle: 'raised' } as const;
  applyCaptionStyle(settings, last);
  player.dispose();
  const next = store();
  expect(captionStyleOf(next.settings)).toEqual(last);
  next.player.dispose();
});

test('the choices are exactly the ones Video.js has', () => {
  const { player, settings } = store();
  const options = (selector: string) => [...settings.el().querySelectorAll<HTMLOptionElement>(`${selector} > select option`)].map((o) => o.value).sort();
  const colors = CAPTION_COLORS.map(([c]) => c).sort();
  for (const field of ['.vjs-text-color', '.vjs-bg-color', '.vjs-window-color']) expect(options(field)).toEqual(colors);
  expect(options('.vjs-font-family')).toEqual([...CAPTION_FONTS].sort());
  expect(options('.vjs-edge-style')).toEqual([...CAPTION_EDGES].sort());
  expect(options('.vjs-font-percent').map(Number)).toEqual([...CAPTION_SIZES]);
  expect(options('.vjs-text-opacity')).toEqual([...TEXT_OPACITIES]);
  expect(options('.vjs-bg-opacity')).toEqual([...CAPTION_OPACITIES]);
  expect(options('.vjs-window-opacity')).toEqual([...CAPTION_OPACITIES]);
  settings.setDefaults();
  expect(styleFromValues(settings.getValues())).toEqual(USUAL_STYLE);
  player.dispose();
});

test('going back to 100% and no edge clears the earlier choice', () => {
  const { player, settings } = store();
  applyCaptionStyle(settings, { ...USUAL_STYLE, fontPercent: 2, edgeStyle: 'uniform' });
  applyCaptionStyle(settings, USUAL_STYLE);
  expect(styleFromValues(settings.getValues())).toEqual(USUAL_STYLE);
  expect(saved()).not.toHaveProperty('fontPercent');
  expect(saved()).not.toHaveProperty('edgeStyle');
  player.dispose();
});

test('missing and unknown values are the usual', () => {
  for (const nothing of [null, undefined, {}]) expect(styleFromValues(nothing)).toEqual(USUAL_STYLE);
  expect(styleFromValues({ fontFamily: 'vowel-marks', vowelMarks: 'yes' })).toEqual(USUAL_STYLE);
  expect(styleFromValues({ color: '#123', fontPercent: 9, edgeStyle: 'toString', later: 1, windowOpacity: '0.5' })).toEqual({ ...USUAL_STYLE, windowOpacity: '0.5' });
});

describe('vowel marks beside the font', () => {
  const USUAL = USUAL_STYLE.fontFamily;
  const EARLIER = { fontFamily: 'vowel-marks' };
  const load = () => {
    const { player, settings } = store();
    const { fontFamily, vowelMarks } = captionStyleOf(settings);
    player.dispose();
    return { fontFamily, vowelMarks };
  };

  test('the font saved by an earlier version carries over', () => {
    localStorage.setItem(SAVED_STYLE_KEY, JSON.stringify({ ...EARLIER, color: '#FF0', fontPercent: 2 }));
    const { player, settings } = store();
    expect(captionStyleOf(settings)).toEqual({ ...USUAL_STYLE, vowelMarks: true, color: '#FF0', fontPercent: 2 });
    player.dispose();
    for (const font of CAPTION_FONTS) {
      localStorage.setItem(SAVED_STYLE_KEY, JSON.stringify({ fontFamily: font }));
      expect(load()).toEqual({ fontFamily: font, vowelMarks: false });
    }
  });

  test('unknown and malformed saved values are the usual', () => {
    for (const bad of ['{', 'null', '5', '[]', '"vowel-marks"', '{"fontFamily":7}', '{"fontFamily":"later"}', '{"fontFamily":["vowel-marks"]}']) {
      localStorage.setItem(SAVED_STYLE_KEY, bad);
      for (const marks of ['', 'true', '0', '{']) {
        localStorage.setItem(SAVED_VOWEL_MARKS_KEY, marks);
        expect(load()).toEqual({ fontFamily: USUAL, vowelMarks: false });
      }
      localStorage.setItem(SAVED_VOWEL_MARKS_KEY, '1');
      expect(load()).toEqual({ fontFamily: USUAL, vowelMarks: true });
    }
  });

  test('a page of the earlier version can read what is saved here, and save over it', () => {
    const { player, settings } = store();
    applyCaptionStyle(settings, { ...USUAL_STYLE, fontFamily: 'casual', vowelMarks: true });
    player.dispose();
    // Only what Video.js itself knows
    expect(saved()).toEqual(valuesFromStyle({ ...USUAL_STYLE, fontFamily: 'casual' }));
    // It saves another size and font: the option is not lost
    localStorage.setItem(SAVED_STYLE_KEY, JSON.stringify({ ...saved(), fontPercent: 2, fontFamily: 'script' }));
    expect(load()).toEqual({ fontFamily: 'script', vowelMarks: true });
    // It chooses its vowel marks font after the option was turned off here
    saveVowelMarks(false);
    localStorage.setItem(SAVED_STYLE_KEY, JSON.stringify(EARLIER));
    expect(load()).toEqual({ fontFamily: USUAL, vowelMarks: true });
  });

  test("saving the option alone keeps the rest, and ends an earlier version's choice", () => {
    localStorage.setItem(SAVED_STYLE_KEY, JSON.stringify({ fontFamily: 'casual', color: '#FF0' }));
    saveVowelMarks(true);
    expect([savedVowelMarks(), saved()]).toEqual([true, { fontFamily: 'casual', color: '#FF0' }]);
    localStorage.setItem(SAVED_STYLE_KEY, JSON.stringify({ ...EARLIER, color: '#FF0' }));
    saveVowelMarks(false);
    expect([savedVowelMarks(), saved(), localStorage.getItem(SAVED_VOWEL_MARKS_KEY)]).toEqual([false, { color: '#FF0' }, null]);
  });

  test('with storage blocked the choice still counts on the page', () => {
    const blocked = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const write = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    const { player, settings } = store();
    applyCaptionStyle(settings, { ...USUAL_STYLE, vowelMarks: true });
    expect(captionStyleOf(settings).vowelMarks).toBe(true);
    player.dispose();
    blocked.mockRestore();
    write.mockRestore();
  });
});

test('a style is a ready-made look whatever its size, font and hidden colours', () => {
  for (const [name, look] of Object.entries(CAPTION_LOOKS)) expect(lookOf({ ...USUAL_STYLE, ...look, fontPercent: 2, fontFamily: 'casual' })).toBe(name);
  expect(lookOf({ ...USUAL_STYLE, windowColor: '#F00' })).toBe('usual');
  expect(lookOf({ ...USUAL_STYLE, ...CAPTION_LOOKS.clear, backgroundColor: '#F00' })).toBe('clear');
  expect(lookOf({ ...USUAL_STYLE, color: '#F00' })).toBeUndefined();
  expect(lookOf({ ...USUAL_STYLE, windowOpacity: '0.5' })).toBeUndefined();
});

test('the look is drawn from colours and their strength', () => {
  const look = captionLook({ ...USUAL_STYLE, color: '#0FF', textOpacity: '0.5', windowColor: '#F00', windowOpacity: '1' });
  expect(look.text).toMatchObject({ color: 'rgba(0, 255, 255, 0.5)', backgroundColor: 'rgba(0, 0, 0, 1)', textShadow: undefined });
  expect(look.band).toEqual({ backgroundColor: 'rgba(255, 0, 0, 1)' });
});
