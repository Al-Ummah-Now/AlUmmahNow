import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_SHORT_FRAMING,
  SHORT_EXTRACT_MAX_SECONDS,
  SHORT_EXTRACT_MIN_SECONDS,
  shortExtractRequestSchema,
  shortExtractionViewSchema,
  shortFramingSchema,
  shortRangeError,
  shortsMonthKey,
  sliceCaptionCueList,
  sliceCaptionCues,
} from '../src/short-extract.ts';
import { studioReframeSchema } from '../src/studio-export.ts';

const base = { startSec: 60, endSec: 90, title: 'Patience' };

test('the range is 5 s to SHORT_MAX_SECONDS (180 s), both inclusive', () => {
  assert.equal(SHORT_EXTRACT_MIN_SECONDS, 5);
  assert.equal(SHORT_EXTRACT_MAX_SECONDS, 180);
  assert.equal(shortRangeError(0, 5), null);
  assert.equal(shortRangeError(10, 190), null);
  assert.equal(shortRangeError(0.1, 5.1), null, 'float noise never refuses an exact 5 s cut');
  assert.equal(shortRangeError(0, 4.999), 'range_too_short');
  assert.equal(shortRangeError(0, 180.001), 'range_too_long');
  assert.equal(shortRangeError(10, 10), 'range_invalid');
  assert.equal(shortRangeError(20, 10), 'range_invalid');
  assert.equal(shortRangeError(-1, 10), 'range_invalid');
  assert.equal(shortRangeError(0, Number.NaN), 'range_invalid');
  assert.equal(shortRangeError(0, 60, 30), 'range_invalid', 'past the end of the source');
  assert.equal(shortRangeError(0, 30, 30), null);
});

test('a request gets the defaults: centred 9:16 crop, draft, source link and captions on', () => {
  const parsed = shortExtractRequestSchema.parse(base);
  assert.deepEqual(parsed.framing, { mode: 'crop', aspect: '9:16', cropX: 0.5 });
  assert.deepEqual(parsed.framing, DEFAULT_SHORT_FRAMING);
  assert.equal(parsed.visibility, 'draft');
  assert.equal(parsed.includeSourceLink, true);
  assert.equal(parsed.copyCaptions, true);
  assert.equal(parsed.suggestionId, undefined);
});

test('a request refuses ranges outside the bounds, on endSec', () => {
  for (const [startSec, endSec] of [[0, 4], [0, 181], [30, 20], [-1, 10]]) {
    const result = shortExtractRequestSchema.safeParse({ ...base, startSec, endSec });
    assert.equal(result.success, false, `${startSec}..${endSec}`);
  }
  const tooLong = shortExtractRequestSchema.safeParse({ ...base, startSec: 0, endSec: 181 });
  assert.equal(tooLong.success, false);
  assert.deepEqual(tooLong.error!.issues.map((i) => [i.path.join('.'), i.message]), [['endSec', 'range_too_long']]);
  assert.equal(shortExtractRequestSchema.safeParse({ ...base, startSec: 0, endSec: 5 }).success, true);
  assert.equal(shortExtractRequestSchema.safeParse({ ...base, startSec: 0, endSec: 180 }).success, true);
});

test('a request is strict: title required and bounded, unknown keys and bad ids refused', () => {
  assert.equal(shortExtractRequestSchema.safeParse({ ...base, title: '   ' }).success, false);
  assert.equal(shortExtractRequestSchema.safeParse({ ...base, title: 'x'.repeat(1001) }).success, false);
  assert.equal(shortExtractRequestSchema.parse({ ...base, title: '  الصبر  ' }).title, 'الصبر');
  assert.equal(shortExtractRequestSchema.safeParse({ ...base, extra: 1 }).success, false);
  assert.equal(shortExtractRequestSchema.safeParse({ ...base, visibility: 'scheduled' }).success, false);
  assert.equal(shortExtractRequestSchema.safeParse({ ...base, suggestionId: 'nope' }).success, false);
  const id = '3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b';
  assert.equal(shortExtractRequestSchema.parse({ ...base, suggestionId: id, visibility: 'public', includeSourceLink: false }).suggestionId, id);
});

test('framing: cropX in [0, 1] defaulting to 0.5, square aspect, blur fit and original', () => {
  assert.deepEqual(shortFramingSchema.parse({ mode: 'crop' }), { mode: 'crop', aspect: '9:16', cropX: 0.5 });
  assert.deepEqual(shortFramingSchema.parse({ mode: 'crop', aspect: '1:1', cropX: 0 }), { mode: 'crop', aspect: '1:1', cropX: 0 });
  assert.equal(shortFramingSchema.parse({ mode: 'crop', cropX: 1 }).mode, 'crop');
  assert.equal(shortFramingSchema.safeParse({ mode: 'crop', cropX: 1.01 }).success, false);
  assert.equal(shortFramingSchema.safeParse({ mode: 'crop', cropX: -0.01 }).success, false);
  assert.equal(shortFramingSchema.safeParse({ mode: 'crop', aspect: '4:5' }).success, false);
  assert.deepEqual(shortFramingSchema.parse({ mode: 'blur_fit' }), { mode: 'blur_fit', aspect: '9:16' });
  assert.equal(shortFramingSchema.safeParse({ mode: 'blur_fit', cropX: 0.2 }).success, false, 'blur fit has no window');
  assert.deepEqual(shortFramingSchema.parse({ mode: 'original' }), { mode: 'original' });
  assert.equal(shortFramingSchema.safeParse({ mode: 'original', aspect: '9:16' }).success, false);
  assert.equal(shortFramingSchema.safeParse({ mode: 'zoom' }).success, false);
});

test('the status view and the allowance month', () => {
  const view = {
    id: 'e1', channelId: 'ch', sourceVideoId: 'v1', targetVideoId: null, startSec: 1, endSec: 10,
    framing: { mode: 'blur_fit' }, title: 'T', visibility: 'draft', includeSourceLink: true, suggestionId: null,
    status: 'rendering', progress: 40, error: null, createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z',
  };
  assert.equal(shortExtractionViewSchema.parse(view).framing.mode, 'blur_fit');
  assert.equal(shortExtractionViewSchema.safeParse({ ...view, status: 'done' }).success, false);
  assert.equal(shortExtractionViewSchema.safeParse({ ...view, progress: 101 }).success, false);
  assert.equal(shortsMonthKey(new Date('2026-12-31T23:59:59Z')), '2026-12');
  assert.equal(shortsMonthKey(new Date('2027-01-01T00:00:00Z')), '2027-01');
});

// --- sliceCaptionCues ------------------------------------------------------------------------------

const MARK = 'Q|t|2:153';
const vtt = [
  'WEBVTT',
  'Kind: captions',
  '',
  'STYLE',
  '::cue { color: white }',
  '',
  'NOTE made by the transcription job',
  '',
  'c1',
  '00:00:55.000 --> 00:01:02.500 align:start position:10%',
  'Before the cut, crossing into it',
  '',
  'c2',
  '00:01:10.000 --> 00:01:15.000',
  `‏يا أيها الذين آمنوا ${MARK}`,
  '',
  '00:01:20.000 --> 00:01:40.000',
  'Crosses the end',
  '',
  'c4',
  '00:01:30.000 --> 00:01:35.000',
  'After the cut',
  '',
].join('\n');

test('keeps overlapping cues, shifts them by -start, clamps to the length, keeps header, style, ids, settings and markers', () => {
  assert.equal(
    sliceCaptionCues(vtt, 60, 90),
    [
      'WEBVTT',
      'Kind: captions',
      '',
      'STYLE',
      '::cue { color: white }',
      '',
      'c1',
      '00:00:00.000 --> 00:00:02.500 align:start position:10%',
      'Before the cut, crossing into it',
      '',
      'c2',
      '00:00:10.000 --> 00:00:15.000',
      `‏يا أيها الذين آمنوا ${MARK}`,
      '',
      '00:00:20.000 --> 00:00:30.000',
      'Crosses the end',
      '',
    ].join('\n'),
  );
});

test('Arabic right-to-left cue text and Quran markers come through byte for byte', () => {
  const out = sliceCaptionCues(vtt, 65, 80);
  assert.ok(out.includes(`‏يا أيها الذين آمنوا ${MARK}`));
  assert.ok(out.includes('00:00:05.000 --> 00:00:10.000'));
  assert.ok(!out.includes('Before the cut'));
});

test('overlapping cues are each kept, and a cue longer than the whole Short fills it', () => {
  const overlapping = 'WEBVTT\n\n00:00:01.000 --> 00:00:30.000\nLong one\n\n00:00:05.000 --> 00:00:08.000\nOn top\n';
  assert.equal(
    sliceCaptionCues(overlapping, 4, 10),
    'WEBVTT\n\n00:00:00.000 --> 00:00:06.000\nLong one\n\n00:00:01.000 --> 00:00:04.000\nOn top\n',
  );
});

test('a cue touching a boundary is not inside the cut, and slivers under 200 ms are dropped', () => {
  const edges = 'WEBVTT\n\n00:00:00.000 --> 00:00:10.000\nEnds at start\n\n00:00:20.000 --> 00:00:25.000\nStarts at end\n\n00:00:19.900 --> 00:00:22.000\nSliver\n';
  assert.equal(sliceCaptionCues(edges, 10, 20), '');
  assert.equal(sliceCaptionCues(edges, 10, 20, 50), 'WEBVTT\n\n00:00:09.900 --> 00:00:10.000\nSliver\n');
});

test('returns an empty string when no cue intersects, for an empty track or a bad range', () => {
  assert.equal(sliceCaptionCues(vtt, 200, 230), '');
  assert.equal(sliceCaptionCues('WEBVTT\n', 0, 30), '');
  assert.equal(sliceCaptionCues('', 0, 30), '');
  assert.equal(sliceCaptionCues(vtt, 90, 60), '');
  assert.equal(sliceCaptionCues(vtt, Number.NaN, 60), '');
});

test('reads CRLF, a BOM, hour-less and comma timestamps, and fractional seconds; skips broken timings', () => {
  const messy = '﻿WEBVTT\r\n\r\n01:00.500 --> 01:03,000\r\nShort form\r\n\r\n00:01:04.000 --> garbage\r\nBroken\r\n';
  assert.equal(sliceCaptionCues(messy, 60.25, 70), 'WEBVTT\n\n00:00:00.250 --> 00:00:02.750\nShort form\n');
});

test('adds the WEBVTT header when the source has none', () => {
  assert.equal(sliceCaptionCues('00:00:01.000 --> 00:00:03.000\nHi\n', 0, 10), 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHi\n');
});

test('the parsed-cue variant keeps segments and renumbers ids', () => {
  const cues = [
    { id: 'c1', startMs: 0, endMs: 1000, segments: [{ type: 'speech' as const, text: 'gone' }] },
    { id: 'c2', startMs: 4000, endMs: 12_000, segments: [{ type: 'quran' as const, range: '2:153', status: 'accepted' as const }] },
    { id: 'c3', startMs: 9000, endMs: 9100, segments: [{ type: 'speech' as const, text: 'sliver' }] },
  ];
  assert.deepEqual(sliceCaptionCueList(cues, 5000, 10_000), [
    { id: 'c1', startMs: 0, endMs: 5000, segments: [{ type: 'quran', range: '2:153', status: 'accepted' }] },
  ]);
  assert.deepEqual(sliceCaptionCueList(cues, 10_000, 5000), []);
});

test('tier allowances: 0 or absent hides each feature, unlimited implies all three, and the shipped tiers ship dark', async () => {
  const tiers = await import('../src/creator-tiers.ts');
  const { tierAllowsShortsExtract, tierAllowsShortsSuggest, tierAllowsShortsSuggestAuto, CREATOR_TIER_BOUNDS } = tiers;
  for (const allows of [tierAllowsShortsExtract, tierAllowsShortsSuggest, tierAllowsShortsSuggestAuto]) {
    assert.equal(allows(null), false);
    assert.equal(allows({ unlimited: false }), false, 'a tier stored before the fields existed');
    assert.equal(allows({ unlimited: true }), true);
  }
  assert.equal(tierAllowsShortsExtract({ unlimited: false, shortsExtractPerMonth: 0 }), false);
  assert.equal(tierAllowsShortsExtract({ unlimited: false, shortsExtractPerMonth: 30 }), true);
  assert.equal(tierAllowsShortsSuggest({ unlimited: false, shortsSuggestHoursPerMonth: 10 }), true);
  assert.equal(tierAllowsShortsSuggestAuto({ unlimited: false, shortsSuggestAutoHoursPerMonth: 0 }), false);
  for (const tier of [tiers.DEFAULT_MEMBER_TIER, tiers.DEFAULT_CREATOR_TIER, tiers.DEFAULT_UNLIMITED_TIER]) {
    assert.equal(tier.shortsExtractPerMonth, 0, tier.id);
    assert.equal(tier.shortsSuggestHoursPerMonth, 0, tier.id);
    assert.equal(tier.shortsSuggestAutoHoursPerMonth, 0, tier.id);
  }
  assert.deepEqual(CREATOR_TIER_BOUNDS.shortsExtractPerMonth, { min: 0, max: 10_000 });
});

test('contract: every shortFramingSchema output is accepted by studioReframeSchema', () => {
  const inputs = [
    { mode: 'crop' },
    { mode: 'crop', aspect: '9:16', cropX: 0 },
    { mode: 'crop', aspect: '9:16', cropX: 0.5 },
    { mode: 'crop', aspect: '1:1', cropX: 0.25 },
    { mode: 'crop', aspect: '1:1', cropX: 1 },
    { mode: 'blur_fit' },
    { mode: 'blur_fit', aspect: '9:16' },
    { mode: 'blur_fit', aspect: '1:1' },
    { mode: 'original' },
  ] as const;
  for (const input of inputs) {
    const framing = shortFramingSchema.parse(input);
    const reframe = studioReframeSchema.parse(framing);
    assert.deepEqual(reframe, framing);
  }
});
