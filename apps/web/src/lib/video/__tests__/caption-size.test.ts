/** Caption size: every step differs, the usual size keeps its floor, and boxes stay in their area. */
import { CAPTION_SIZES } from '../caption-style';
import { captionSize, keepCaptionSizes, sizeCaptions, SMALLEST, USUAL_FLOOR } from '../caption-size';

describe('captionSize', () => {
  it.each([USUAL_FLOOR, 16, 24, 40])('gives every step its own size where the usual is %dpx', (usual) => {
    const sizes = CAPTION_SIZES.map((step) => captionSize(usual, step));
    expect(captionSize(usual, 1)).toBe(usual);
    expect(sizes[0]).toBeGreaterThanOrEqual(SMALLEST);
    for (let i = 1; i < sizes.length; i++) expect(sizes[i]! - sizes[i - 1]!).toBeGreaterThanOrEqual(1);
  });

  it('is the viewer\'s choice of the usual size, and never too small to read', () => {
    expect(CAPTION_SIZES.map((step) => captionSize(13, step))).toEqual([10, 11.5, 13, 16.25, 19.5, 22.75, 26, 39, 52]);
    // Where half is still readable, half it is
    expect(captionSize(40, 0.5)).toBe(20);
  });
});

/** jsdom lays nothing out: a caption is one line, 1.4 times its font size, and never too wide */
function area(height: number, bottoms: number[]) {
  const el = document.createElement('div');
  el.getBoundingClientRect = () => ({ height, width: 320 }) as DOMRect;
  const cues = bottoms.map((bottom) => {
    const cue = el.appendChild(document.createElement('div'));
    cue.className = 'vjs-text-track-cue';
    cue.style.bottom = `${bottom}px`;
    const text = cue.appendChild(document.createElement('div'));
    const tall = () => parseFloat(cue.style.fontSize || '0') * 1.4;
    Object.defineProperty(cue, 'offsetHeight', { get: tall });
    Object.defineProperty(cue, 'clientWidth', { value: 320 });
    text.getBoundingClientRect = () => ({ height: tall(), width: 100 }) as DOMRect;
    return cue;
  });
  return { el, cues };
}
const size = (cue: HTMLElement) => parseFloat(cue.style.fontSize);

describe('sizeCaptions', () => {
  it('draws the step on a phone, from the bottom edge it had', () => {
    const { el, cues } = area(150, [0]);
    for (const step of CAPTION_SIZES) {
      sizeCaptions(el, step);
      expect(size(cues[0]!)).toBeCloseTo(captionSize(13, step), 5);
      expect(cues[0]!.style.bottom).toBe('0px');
    }
  });

  it('stacks two captions, and makes them smaller only until both fit', () => {
    const { el, cues } = area(150, [0, 12]);
    sizeCaptions(el, 2);
    expect(size(cues[0]!)).toBe(26);
    expect(parseFloat(cues[1]!.style.bottom)).toBeCloseTo(26 * 1.4, 5);
    sizeCaptions(el, 4);
    expect(size(cues[0]!)).toBeLessThan(150 / 2 / 1.4 + 0.01);
    expect(size(cues[0]!)).toBeGreaterThan(40);
    expect(parseFloat(cues[1]!.style.bottom) + size(cues[1]!) * 1.4).toBeLessThanOrEqual(150.01);
  });

  it('never draws a bigger step smaller than the one before it', () => {
    // One line in a low frame: 300% just fits, 400% does not
    for (const height of [55, 56, 57, 60, 64, 70]) {
      const { el, cues } = area(height, [0]);
      sizeCaptions(el, 3);
      const three = size(cues[0]!);
      sizeCaptions(el, 4);
      expect(size(cues[0]!)).toBeGreaterThanOrEqual(three);
      expect(size(cues[0]!) * 1.4).toBeLessThanOrEqual(height);
    }
  });

  it('leaves a row for the credit under the bottom captions, at the same size, and none at the top', () => {
    const { el, cues } = area(600, [0, 558]);
    sizeCaptions(el, 1, true);
    expect(size(cues[0]!)).toBe(30);
    // 21px, one and a half lines of it, and 4px
    expect(cues[0]!.style.bottom).toBe('36px');
    expect(cues[1]!.style.top).toBe('0px');
  });

  it('leaves a large player as Video.js laid it out', () => {
    const { el, cues } = area(600, [0]);
    sizeCaptions(el, 1);
    expect(size(cues[0]!)).toBe(30);
    expect(cues[0]!.style.top).toBe('');
  });
});

it('sizes the captions after each draw', () => {
  const { el, cues } = area(150, [0]);
  const root = document.createElement('div');
  const draw = jest.fn(() => { root.replaceChildren(el); });
  const display = { el: () => root, updateForTrack: draw as (tracks: unknown) => void };
  const parts: Record<string, unknown> = { textTrackDisplay: display, textTrackSettings: { getValues: () => ({ fontPercent: 1.5 }) } };
  keepCaptionSizes({ getChild: (name) => parts[name] });
  display.updateForTrack([]);
  expect(draw).toHaveBeenCalledTimes(1);
  expect(size(cues[0]!)).toBe(19.5);
});
