/**
 * Overlapping SRT/SBV cues are accepted as written, with a warning, the way
 * WebVTT overlaps always were. Before, "Invalid subtitle file: Timing overlap
 * between cues 94 and 95" refused the whole file (Tools import.attach, Studio
 * upload, admin sidecars and the YouTube import all store through
 * SubtitleService.processSubtitle). Impossible timing still fails the file.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SubtitleService } from '../src/lib/subtitles';
import { SubtitleConverter } from '../src/lib/subtitles/converter';
import { SubtitleValidator } from '../src/lib/subtitles/validator';
import { findTimingOverlaps } from '../src/lib/subtitles/parser';
import { storeSubtitleTrack } from '../src/lib/subtitles/store';
import { MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
/** 12.5 s → "00:00:12.500" with the given millisecond separator. */
function clock(seconds: number, sep: '.' | ',', hourWidth = 2): string {
  const ms = Math.round(seconds * 1000);
  return `${pad(Math.floor(ms / 3_600_000), hourWidth)}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${sep}${pad(ms % 1000, 3)}`;
}

/**
 * Shaped like the failing file: 120 cues back to back, except cue 95 starts
 * 1.2 s before cue 94 ends (two speakers talking over each other).
 */
function timings(): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 1; i <= 120; i++) out.push([i * 3, i * 3 + 2.5]);
  out[93] = [282, 286.2]; // cue 94
  out[94] = [285, 287.9]; // cue 95 starts before cue 94 ends
  return out;
}

function srt(cues = timings()): string {
  return cues.map(([s, e], i) => `${i + 1}\n${clock(s, ',')} --> ${clock(e, ',')}\nLine ${i + 1}\n`).join('\n');
}

function sbv(cues = timings()): string {
  return cues.map(([s, e], i) => `${clock(s, '.', 1)},${clock(e, '.', 1)}\nLine ${i + 1}\n`).join('\n');
}

const CUE_94 = '00:04:42.000 --> 00:04:46.200';
const CUE_95 = '00:04:45.000 --> 00:04:47.900';

for (const [format, build] of [['srt', srt], ['sbv', sbv]] as const) {
  describe(`overlapping ${format.toUpperCase()} cues`, () => {
    it('validate as a warning, not an error', () => {
      const result = new SubtitleConverter().parseAndValidate(build(), format);
      assert.equal(result.format, format);
      assert.equal(result.validation.valid, true);
      assert.deepEqual(result.validation.errors, []);
      assert.deepEqual(result.validation.warnings?.map((w) => w.message), ['Timing overlap between cues 94 and 95']);
    });

    it('convert to WebVTT keeping every cue timing as written', async () => {
      const out = await new SubtitleService().processSubtitle(build(), 'en', 'u1');
      assert.equal(out.originalFormat, format);
      const vtt = out.webvttContent;
      assert.ok(vtt.startsWith('WEBVTT'));
      assert.ok(vtt.includes(`${CUE_94}\nLine 94`), 'cue 94 is not trimmed');
      assert.ok(vtt.includes(`${CUE_95}\nLine 95`), 'cue 95 is not moved');
      assert.equal(vtt.split(' --> ').length - 1, 120, 'no cue dropped');
    });
  });
}

describe('impossible timing still fails the file', () => {
  const cases: Array<[string, string, string]> = [
    ['srt end before start', 'srt', '1\n00:00:05,000 --> 00:00:04,000\nBackwards\n'],
    ['srt end equal to start', 'srt', '1\n00:00:05,000 --> 00:00:05,000\nZero length\n'],
    ['srt negative start', 'srt', '1\n-00:00:01,000 --> 00:00:04,000\nNegative\n'],
    ['srt unparseable time', 'srt', '1\n00:00:01,000 --> 00:00:04,000\nFine\n\n2\n00:00:0x,000 --> 00:00:09,000\nBroken\n'],
    ['sbv end before start', 'sbv', '0:00:05.000,0:00:04.000\nBackwards\n'],
    ['sbv unparseable time', 'sbv', '0:00:01.000,0:00:04.000\nFine\n\n0:00:05.000,0:00:0x.000\nBroken\n'],
  ];
  for (const [name, format, content] of cases) {
    it(name, async () => {
      await assert.rejects(new SubtitleService().processSubtitle(content, 'en', 'u1'), /^Error: Invalid subtitle file: Invalid timing for cue/);
    });
  }

  it('an overlap next to an impossible cue reports only the impossible one', async () => {
    const cues = timings();
    cues[9] = [40, 39];
    await assert.rejects(new SubtitleService().processSubtitle(srt(cues), 'en', 'u1'), (err: Error) => {
      assert.match(err.message, /Invalid timing for cue 10/);
      assert.doesNotMatch(err.message, /overlap/);
      return true;
    });
  });
});

describe('SubtitleValidator.validateSubtitleData', () => {
  it('treats overlaps as warnings', () => {
    const cues = timings().map(([startTime, endTime], i) => ({ startTime, endTime, text: `Line ${i + 1}` }));
    const result = new SubtitleValidator().validateSubtitleData({ cues });
    assert.equal(result.valid, true);
    assert.deepEqual(result.warnings?.map((w) => w.message), ['Timing overlap between cues 94 and 95']);
  });
});

describe('storeSubtitleTrack (import.attach, Studio upload, YouTube import)', () => {
  it('stores an overlapping SRT track on the video', async () => {
    const videos = new MemoryBucket({ v1: videoFixture() });
    const subtitles = new MemoryBucket();
    const saved = await storeSubtitleTrack({ SEARCH_DB: new SqliteD1() as never, videos: videos as never, subtitles: subtitles as never }, { id: 'v1', userId: 'owner' }, { file: srt(), language: 'en', userId: 'owner', apiBaseUrl: 'https://api.test' });
    assert.equal(saved.status, 'ok');
    assert.ok(subtitles.store.get('v1/en.vtt')?.includes(`${CUE_95}\nLine 95`));
    const original = [...subtitles.store.keys()].find((k) => /^v1\/versions\/en\/cv_\w+\/original\.srt$/.test(k));
    assert.equal(subtitles.store.get(original!), srt());
    assert.deepEqual(videos.read('v1').subtitleLanguages, ['en']);
  });
});

describe('subtitle file errors the person can fix (wiki AUN-AGENTS §6.2)', () => {
  it('a file over 16 MB is captions_too_large; an unknown format is invalid_request', async () => {
    const { SubtitleFileError } = await import('../src/lib/subtitles');
    const service = new SubtitleService();
    const huge = `WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n${'a'.repeat(16 * 1024 * 1024)}\n`;
    await assert.rejects(service.processSubtitle(huge, 'en', 'u1'), (error: unknown) => error instanceof SubtitleFileError && error.code === 'captions_too_large');
    await assert.rejects(service.processSubtitle('just some words', 'en', 'u1'), (error: unknown) => error instanceof SubtitleFileError && error.code === 'invalid_request');
  });
});

it('enumerates nested and equal-start overlaps in file order and excludes touching cues', () => {
  for (const [ranges, pairs] of [
    [[[0, 5], [0, 2], [2, 5], [5, 6]], [[0, 1], [0, 2]]],
    [[[5, 6], [0, 2], [2, 5], [0, 5]], [[1, 3], [2, 3]]],
  ]) {
    const cues = ranges.map(([startTime, endTime]) => ({ startTime, endTime, text: 'x' }));
    assert.deepEqual(findTimingOverlaps(cues), pairs.map(([cue1, cue2]) => ({ cue1, cue2 })));
  }
});
