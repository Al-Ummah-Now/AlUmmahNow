import { SHORT_EXTRACT_MAX_SECONDS, SHORT_EXTRACT_MIN_SECONDS } from '@al-ummah/shared-types';
import { canKeepOriginal, clampRange, defaultFraming, parseShortQuery, shortOutputSize } from '../shorts';

const q = (s: string) => new URLSearchParams(s);
const UUID = '0b5e3c1a-6f4d-4f2b-9a51-2b0d7a1c9e10';

describe('clampRange', () => {
  it('keeps a valid range', () => {
    expect(clampRange({ startSec: 10, endSec: 70 }, 600)).toEqual({ startSec: 10, endSec: 70 });
  });

  it('enforces the 5 s minimum by moving the other handle', () => {
    expect(clampRange({ startSec: 10, endSec: 12 }, 600, 'end')).toEqual({ startSec: 7, endSec: 12 });
    expect(clampRange({ startSec: 10, endSec: 12 }, 600, 'start')).toEqual({ startSec: 10, endSec: 15 });
  });

  it('enforces the 180 s maximum', () => {
    const r = clampRange({ startSec: 0, endSec: 400 }, 600, 'end');
    expect(r.endSec - r.startSec).toBe(SHORT_EXTRACT_MAX_SECONDS);
    expect(r).toEqual({ startSec: 220, endSec: 400 });
    expect(clampRange({ startSec: 0, endSec: 400 }, 600, 'start')).toEqual({ startSec: 0, endSec: 180 });
  });

  it('stays inside the source', () => {
    expect(clampRange({ startSec: -4, endSec: 900 }, 100, 'end')).toEqual({ startSec: 0, endSec: 100 });
    expect(clampRange({ startSec: 98, endSec: 100 }, 100, 'start')).toEqual({ startSec: 95, endSec: 100 });
  });

  it('snaps to tenths', () => {
    expect(clampRange({ startSec: 1.234, endSec: 9.87 }, 100)).toEqual({ startSec: 1.2, endSec: 9.9 });
  });

  it('never asks for more than a short source has', () => {
    expect(clampRange({ startSec: 0, endSec: 60 }, 40)).toEqual({ startSec: 0, endSec: 40 });
    // Sub-tenth source duration never rounds end past duration (S2)
    expect(clampRange({ startSec: 0, endSec: 10.05 }, 10.05)).toEqual({ startSec: 0, endSec: 10 });
    expect(parseShortQuery(q('start=5&end=10.05'), 10.05).range).toEqual({ startSec: 5, endSec: 10 });
    expect(SHORT_EXTRACT_MIN_SECONDS).toBe(5);
  });
});

describe('parseShortQuery (the AUN-SHORTS-SUGGEST deep link)', () => {
  it('reads every parameter', () => {
    const r = parseShortQuery(q(`start=754.5&end=842&title=On%20patience&suggestionId=${UUID}&framing=crop&cropX=0.42`), 3600);
    expect(r).toEqual({ range: { startSec: 754.5, endSec: 842 }, title: 'On patience', suggestionId: UUID, framing: { mode: 'crop', aspect: '9:16', cropX: 0.42 }, suggested: true });
  });

  it('falls back silently on bad values', () => {
    const r = parseShortQuery(q('start=abc&end=-3&suggestionId=nope&framing=zoom&cropX=9'), 3600);
    expect(r).toEqual({ range: { startSec: 0, endSec: 60 }, title: undefined, suggestionId: undefined, framing: undefined, suggested: false });
  });

  it('clamps cropX and a too-long range', () => {
    const r = parseShortQuery(q('start=10&end=500&framing=crop&cropX=4'), 3600);
    expect(r.range).toEqual({ startSec: 320, endSec: 500 });
    expect(r.framing).toEqual({ mode: 'crop', aspect: '9:16', cropX: 1 });
  });

  it('accepts original only for portrait or square sources', () => {
    expect(parseShortQuery(q('framing=original'), 100, { width: 1920, height: 1080 }).framing).toBeUndefined();
    expect(parseShortQuery(q('framing=original'), 100, { width: 1080, height: 1920 }).framing).toEqual({ mode: 'original' });
    expect(parseShortQuery(q('framing=blur_fit&aspect=1:1'), 100).framing).toEqual({ mode: 'blur_fit', aspect: '1:1' });
  });

  it('keeps a long title whole (the API refuses one over the cap, nothing is cut)', () => {
    expect(parseShortQuery(q(`title=${'a'.repeat(1500)}`), 100).title).toHaveLength(1500);
  });
});

describe('framing and output size', () => {
  it('keeps original for portrait and square only', () => {
    expect(canKeepOriginal(1920, 1080)).toBe(false);
    expect(canKeepOriginal(1080, 1080)).toBe(true);
    expect(canKeepOriginal(720, 1280)).toBe(true);
    expect(canKeepOriginal()).toBe(false);
    expect(defaultFraming(1920, 1080)).toEqual({ mode: 'crop', aspect: '9:16', cropX: 0.5 });
    expect(defaultFraming(1080, 1920)).toEqual({ mode: 'original' });
  });

  it('is the full frame from a large source', () => {
    expect(shortOutputSize({ mode: 'crop', aspect: '9:16', cropX: 0.5 }, { width: 3840, height: 2160 })).toEqual({ width: 1080, height: 1920, reduced: false });
    expect(shortOutputSize({ mode: 'crop', aspect: '1:1', cropX: 0.5 }, { width: 1920, height: 1080 })).toEqual({ width: 1080, height: 1080, reduced: false });
  });

  it('never upscales a small source (matches the media job)', () => {
    // 1280 × 720: the 9:16 crop window is 404 × 720, so the Short is 404 × 720 (even, no upscale)
    expect(shortOutputSize({ mode: 'crop', aspect: '9:16', cropX: 0.5 }, { width: 1280, height: 720 })).toEqual({ width: 404, height: 720, reduced: true });
    expect(shortOutputSize({ mode: 'blur_fit', aspect: '9:16' }, { width: 1280, height: 720 })).toEqual({ width: 1080, height: 1920, reduced: false });
    expect(shortOutputSize({ mode: 'blur_fit', aspect: '9:16' }, { width: 640, height: 360 })).toEqual({ width: 640, height: 1136, reduced: true });
    expect(shortOutputSize({ mode: 'original' }, { width: 720, height: 1280 })).toEqual({ width: 720, height: 1280, reduced: true });
  });
});
