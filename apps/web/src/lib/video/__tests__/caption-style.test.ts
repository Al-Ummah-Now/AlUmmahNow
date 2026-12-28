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
  lookOf,
  SAVED_STYLE_KEY,
  styleFromValues,
  TEXT_OPACITIES,
  USUAL_STYLE,
  valuesFromStyle,
  VOWEL_MARKS_FONT,
  type CaptionSettingsStore,
  type CaptionStyle,
} from '../caption-style';
import { addVowelMarksFont } from '../caption-font';

const saved = () => JSON.parse(localStorage.getItem(SAVED_STYLE_KEY) ?? 'null');

/** Video.js's real settings component, as the player makes it */
function store() {
  document.body.innerHTML = '<video class="video-js"></video>';
  const player = videojs(document.querySelector('video')!, { persistTextTrackSettings: true } as never);
  const settings = (player as unknown as { getChild(n: string): CaptionSettingsStore & { el(): HTMLElement } }).getChild('textTrackSettings');
  addVowelMarksFont(player as unknown as Parameters<typeof addVowelMarksFont>[0]);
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
    ...CAPTION_FONTS.map((fontFamily) => ({ fontFamily })),
    ...CAPTION_EDGES.map((edgeStyle) => ({ edgeStyle })),
    ...CAPTION_COLORS.flatMap(([color]) => [{ color }, { backgroundColor: color }, { windowColor: color }]),
    ...TEXT_OPACITIES.map((textOpacity) => ({ textOpacity })),
    ...CAPTION_OPACITIES.flatMap((o) => [{ backgroundOpacity: o }, { windowOpacity: o }]),
  ];
  const { player, settings } = store();
  for (const part of each) {
    const style = { ...USUAL_STYLE, ...part };
    applyCaptionStyle(settings, style);
    expect(styleFromValues(settings.getValues())).toEqual(style);
    expect(settings.getValues()).toEqual(valuesFromStyle(style));
    expect(saved()).toEqual(valuesFromStyle(style));
  }
  const last = { ...USUAL_STYLE, fontFamily: VOWEL_MARKS_FONT, fontPercent: 3, edgeStyle: 'raised' } as const;
  applyCaptionStyle(settings, last);
  player.dispose();
  const next = store();
  expect(styleFromValues(next.settings.getValues())).toEqual(last);
  next.player.dispose();
});

test('the choices are exactly the ones Video.js has, plus the vowel marks font', () => {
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
  // Studio's caption preview saves the font alone
  expect(styleFromValues({ fontFamily: 'vowel-marks' })).toEqual({ ...USUAL_STYLE, fontFamily: 'vowel-marks' });
  expect(styleFromValues({ color: '#123', fontPercent: 9, edgeStyle: 'toString', later: 1, windowOpacity: '0.5' })).toEqual({ ...USUAL_STYLE, windowOpacity: '0.5' });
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
