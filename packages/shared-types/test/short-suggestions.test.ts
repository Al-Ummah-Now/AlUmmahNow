import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SHORT_SUGGEST_MAX_SECONDS,
  SHORT_SUGGEST_MIN_SECONDS,
  applyShortGuardrails,
  audioSignalsFor,
  buildAnalysisWindows,
  dedupeCandidates,
  formatTimestamp,
  hookAppearsIn,
  isShortsSuggestPayload,
  maskedCueText,
  opensWithContinuation,
  parseShortCandidates,
  parseTimestamp,
  protectQuranSpans,
  protectRulingBoundaries,
  quranMarker,
  quranSpansFromLines,
  shortSuggestionListQuerySchema,
  shortSuggestMinutes,
  snapToPause,
  suggestLinesFromCues,
  type SuggestLine,
} from '../src/short-suggestions.ts';
import { readFileSync } from 'node:fs';
import type { CaptionCue } from '../src/captions';
import type { AudioProfilePause } from '../src/shorts-audio-profile';

const pause = (startSec: number, endSec: number): AudioProfilePause => ({ startSec, endSec, durationSec: endSec - startSec });
const line = (startSec: number, endSec: number, text: string, quran = false): SuggestLine => ({ startSec, endSec, text, quran });

test('MessageType.ShortsSuggest takes 300, its own range, and no explicit value is used twice', () => {
  // queue.ts is an enum (not loadable under strip-types): its explicit values are read from the source
  const source = readFileSync(new URL('../src/queue.ts', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('export enum MessageType'), source.indexOf('\n}\n', source.indexOf('export enum MessageType')));
  assert.match(body, /\n\s*ShortsSuggest = 300,/);
  const values = [...body.matchAll(/^\s*[A-Za-z]+ = (\d+),/gm)].map((m) => Number(m[1]));
  assert.ok(values.length > 10);
  assert.equal(new Set(values).size, values.length);
});

test('clips are 30 to 180 seconds (a Short under the Short rule)', () => {
  assert.equal(SHORT_SUGGEST_MIN_SECONDS, 30);
  assert.equal(SHORT_SUGGEST_MAX_SECONDS, 180);
  assert.equal(shortSuggestMinutes(61), 2);
  assert.equal(shortSuggestMinutes(3600), 60);
});

// --- snapToPause --------------------------------------------------------------------------------

test('snapToPause: a start lands just before speech resumes, an end just after it stops, inside the silence', () => {
  const pauses = [pause(10, 11), pause(30, 30.5), pause(60, 62)];
  assert.equal(snapToPause(12, pauses, 4, 'start'), 10.75, 'lead-in of 0.25 s before the speech');
  assert.equal(snapToPause(12, pauses, 4, 'end'), 10.4, 'tail of 0.4 s after the speech stops');
  assert.equal(snapToPause(30.2, pauses, 4, 'start'), 30.25, 'already in a pause: moves to clean lead-in');
  assert.equal(snapToPause(12, [pause(10, 30)], 4, 'start'), 29.75, 'long pause start trims dead air');
  assert.equal(snapToPause(28, [pause(10, 30)], 4, 'end'), 10.4, 'long pause end trims dead air');
  assert.equal(snapToPause(29, pauses, 4, 'start'), 30.25, 'short pause: the lead is clamped into it');
  assert.equal(snapToPause(45, pauses, 4, 'start'), null, 'no pause within reach');
  assert.equal(snapToPause(57, pauses, 4, 'end'), 60.4, 'the nearest pause wins');
  assert.equal(snapToPause(Number.NaN, pauses), null);
});

// --- Quran spans --------------------------------------------------------------------------------

test('quran markers carry the reference, never the text', () => {
  assert.equal(quranMarker('2:255:1-2:255:50'), '[QURAN:2:255]');
  assert.equal(quranMarker('112:1:1-112:4:5'), '[QURAN:112:1-4]');
  assert.equal(quranMarker('nonsense'), '[QURAN]');
  const cue: CaptionCue = { id: 'c1', startMs: 0, endMs: 5000, segments: [{ type: 'speech', text: 'قال الله تعالى' }, { type: 'quran', range: '2:255:1-2:255:50', status: 'accepted', heard: 'الله لا اله الا هو' }] };
  assert.equal(maskedCueText(cue), 'قال الله تعالى [QURAN:2:255]');
  assert.ok(!maskedCueText(cue).includes('لا اله'), 'what the ASR heard never reaches the model');
});

test('consecutive Quran cues (≤ 1.5 s apart) are one recited passage', () => {
  const lines = suggestLinesFromCues([
    { id: 'a', startMs: 0, endMs: 4000, segments: [{ type: 'speech', text: 'speech' }] },
    { id: 'b', startMs: 10_000, endMs: 15_000, segments: [{ type: 'quran', range: '1:1:1-1:1:4', status: 'accepted' }] },
    { id: 'c', startMs: 16_000, endMs: 20_000, segments: [{ type: 'quran', range: '1:2:1-1:2:4', status: 'exact' as never }] },
    { id: 'd', startMs: 40_000, endMs: 42_000, segments: [{ type: 'quran', range: '1:3:1-1:3:2', status: 'accepted' }] },
  ]);
  assert.deepEqual(quranSpansFromLines(lines), [{ startSec: 10, endSec: 20 }, { startSec: 40, endSec: 42 }]);
});

test('protectQuranSpans widens a boundary out of a recitation, or drops the clip past 180 s', () => {
  const spans = [{ startSec: 100, endSec: 130 }];
  assert.deepEqual(protectQuranSpans(110, 200, spans), { startSec: 100, endSec: 200, widened: true }, 'start inside: moves back to the span start');
  assert.deepEqual(protectQuranSpans(40, 120, spans), { startSec: 40, endSec: 130, widened: true }, 'end inside: moves on to the span end');
  assert.deepEqual(protectQuranSpans(40, 100, spans), { startSec: 40, endSec: 100, widened: false }, 'ending exactly where the recitation starts is fine');
  assert.deepEqual(protectQuranSpans(90, 140, spans), { startSec: 90, endSec: 140, widened: false }, 'a whole recitation inside the clip is fine');
  assert.equal(protectQuranSpans(-40 + 100, 125, [{ startSec: 100, endSec: 260 }]), null, 'widening to 200 s would break the Short rule: dropped');
  assert.equal(protectQuranSpans(0, 115, [{ startSec: 100, endSec: 181 }]), null, 'exactly over 180 s: dropped');
  assert.deepEqual(protectQuranSpans(0, 115, [{ startSec: 100, endSec: 180 }]), { startSec: 0, endSec: 180, widened: true }, '180 s exactly is allowed');
});

// --- Rulings ------------------------------------------------------------------------------------

test('exception and condition words are found at the start of the next sentence (Arabic and English)', () => {
  for (const s of ['إلا إذا كان مريضا', 'إلّا من عذر', 'لكن بشرط أن يكون طاهرا', 'ولكنّ العلماء اختلفوا', 'بشرطِ النية', 'غير أن الجمهور قالوا', 'فإلا فلا',
    'Unless he is travelling', 'except when it is fard', 'However, the scholars differ', 'provided that the intention is there', 'on condition that he repays it']) {
    assert.equal(opensWithContinuation(s), true, s);
  }
  for (const s of ['ألا إن أولياء الله', 'والصلاة عماد الدين', 'لا إله إلا الله', 'The words إلا are discussed here', 'He said except the one who', 'The prayer is the pillar of the religion', 'He went to the masjid and prayed']) {
    assert.equal(opensWithContinuation(s), false, s);
  }
});

test('protectRulingBoundaries keeps a ruling with its exception (Arabic), sentence by sentence', () => {
  const lines = [
    line(0, 20, 'الصيام واجب على كل مسلم بالغ'),
    line(20, 60, 'فمن أفطر عامدا فعليه القضاء'),
    line(60.4, 75, 'إلا أن يكون مريضا أو على سفر'),
    line(75.2, 90, 'لكن بشرط أن يقضي بعد ذلك'),
    line(92, 110, 'وننتقل الآن إلى مسألة أخرى'),
  ];
  assert.deepEqual(protectRulingBoundaries(0, 60.2, lines), { startSec: 0, endSec: 90, widened: true });
  assert.deepEqual(protectRulingBoundaries(0, 91, lines), { startSec: 0, endSec: 91, widened: false }, 'the next sentence starts a new topic');
  assert.equal(protectRulingBoundaries(0, 60.2, lines, 80), null, 'widening past the maximum drops the clip');
});

test('protectRulingBoundaries (English): "however" after the end pulls it on; a cut inside the sentence counts too', () => {
  const lines = [
    line(0, 40, 'Combining prayers is allowed when travelling.'),
    line(40.5, 55, 'However, the Hanafis only allow it at Arafah and Muzdalifah.'),
    line(55.5, 70, 'Now let us talk about fasting.'),
  ];
  assert.deepEqual(protectRulingBoundaries(5, 40.2, lines), { startSec: 5, endSec: 55, widened: true });
  assert.deepEqual(protectRulingBoundaries(5, 45, lines), { startSec: 5, endSec: 55, widened: true }, 'the end fell inside the exception');
  assert.deepEqual(protectRulingBoundaries(5, 40.2, lines, 30), null);
});

// --- Windows --------------------------------------------------------------------------------------

function lecture(hours: number, every = 10): SuggestLine[] {
  const lines: SuggestLine[] = [];
  for (let t = 0; t < hours * 3600; t += every) lines.push(line(t, t + every - 0.5, `sentence at ${t}`));
  return lines;
}

test('a 1-hour lecture is 6 windows of 12 minutes with 2 minutes of overlap; 3 hours is 18', () => {
  const one = buildAnalysisWindows(lecture(1), 3600);
  assert.equal(one.length, 6);
  assert.deepEqual(one.slice(0, 2).map((w) => [w.startSec, w.lines[w.lines.length - 1]!.startSec]), [[0, 710], [600, 1310]]);
  assert.equal(one[1]!.startSec - one[0]!.startSec, 600, 'stride 10 minutes');
  assert.ok(one[0]!.endSec - one[1]!.startSec >= 119, '2 minutes overlap');
  assert.equal(one[one.length - 1]!.lines[one[one.length - 1]!.lines.length - 1]!.startSec, 3590, 'the last window reaches the end');
  const three = buildAnalysisWindows(lecture(3), 3 * 3600);
  assert.equal(three.length, 18);
  assert.deepEqual(three.map((w) => w.index), [...Array(18).keys()]);
  // Every line is in at least one window
  const covered = new Set(three.flatMap((w) => w.lines.map((l) => l.startSec)));
  assert.equal(covered.size, 3 * 360);
});

test('short videos are one window; a window never cuts a line or a recited passage', () => {
  assert.equal(buildAnalysisWindows(lecture(0.25), 900).length, 1, '15 minutes: one window');
  assert.deepEqual(buildAnalysisWindows([], 3600), []);
  const lines = lecture(0.5, 10).map((l) => (l.startSec >= 700 && l.startSec <= 740 ? { ...l, quran: true } : l));
  const windows = buildAnalysisWindows(lines, 1800);
  const first = windows[0]!;
  assert.equal(first.lines[first.lines.length - 1]!.startSec, 740, 'runs on through the recitation that crosses the 12-minute edge');
  assert.equal(first.endSec, 749.5, 'ends at the end of a line, not mid-sentence');
  assert.throws(() => buildAnalysisWindows(lines, 1800, 100, 100));
});

test('dedupeCandidates keeps the better of two overlapping candidates from neighbouring windows', () => {
  const kept = dedupeCandidates([
    { id: 'a', startSec: 650, endSec: 760, score: 70 },
    { id: 'b', startSec: 655, endSec: 765, score: 85 }, // same clip, found again in the overlap
    { id: 'c', startSec: 740, endSec: 830, score: 60 }, // overlaps b by 25 s of 90: kept
    { id: 'd', startSec: 100, endSec: 160, score: 85 },
  ]);
  assert.deepEqual(kept.map((k) => k.id), ['d', 'b', 'c']);
});

// --- Guardrails together ------------------------------------------------------------------------

test('applyShortGuardrails: snaps to pauses, widens around Quran and rulings, enforces 30–180 s', () => {
  const lines = [
    line(0, 30, 'Patience is half of faith.'),
    line(30.5, 60, 'Allah says [QURAN:2:153]', true),
    line(60.5, 90, 'This is the reward of the patient.'),
    line(90.5, 100, 'Except the one who complains to people.'),
    line(101, 200, 'Next topic.'),
  ];
  const pauses = [pause(29.9, 30.5), pause(60, 60.5), pause(90, 90.5), pause(100, 101)];
  const ctx = { durationSec: 300, lines, pauses, quranSpans: quranSpansFromLines(lines) };
  const ok = applyShortGuardrails({ startSec: 31, endSec: 89 }, ctx);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.startSec, 30.25, 'snapped into the pause before the verse (the verse is kept whole)');
    assert.equal(ok.endSec, 100.4, 'pulled on through the exception, then into the pause after it');
    assert.deepEqual(ok.widened, ['ruling']);
    assert.deepEqual(ok.snapped, { start: 'pause', end: 'pause' });
  }
  const insideVerse = applyShortGuardrails({ startSec: 45, endSec: 89 }, { ...ctx, pauses: [] });
  assert.equal(insideVerse.ok, false, '45 s is far from any edge: it would cut a word');
  assert.deepEqual(applyShortGuardrails({ startSec: 0.5, endSec: 20 }, ctx), { ok: false, reason: 'mid_word' }, 'no pause or caption edge within 4 s of 20 s');
  assert.deepEqual(applyShortGuardrails({ startSec: 0.5, endSec: 29.5 }, { ...ctx, minSec: 45 }), { ok: false, reason: 'too_short' });
  assert.deepEqual(applyShortGuardrails({ startSec: 50, endSec: 20 }, ctx), { ok: false, reason: 'range_invalid' });
  const long = applyShortGuardrails({ startSec: 0.5, endSec: 199 }, ctx);
  assert.deepEqual(long, { ok: false, reason: 'too_long' });
  // S2: ruling widening past durationSec must reject instead of silently cutting the exception
  const clippedRuling = applyShortGuardrails(
    { startSec: 100, endSec: 150 },
    {
      durationSec: 170,
      lines: [line(100, 150, 'Ruling statement.'), line(150.5, 185, 'Unless he is ill.')],
      pauses: [],
      quranSpans: [],
    },
  );
  assert.deepEqual(clippedRuling, { ok: false, reason: 'ruling_too_long' });
});

test('applyShortGuardrails drops a clip whose Quran widening would pass 180 s', () => {
  const lines = [line(0, 10, 'Intro.'), line(10.5, 150, '[QURAN:18:1-110]', true), line(150.5, 400, 'After.')];
  const out = applyShortGuardrails({ startSec: 100, endSec: 260 }, { durationSec: 400, lines, pauses: [pause(10, 10.5), pause(150, 150.5)], quranSpans: quranSpansFromLines(lines) });
  assert.deepEqual(out, { ok: false, reason: 'mid_word' }, '100 s is inside the recitation with no edge in reach');
  // Two verses recited as one passage (10.5–100 s); a clip that starts at the second one would have to start at 10.5 s
  const passage = [line(0, 10, 'Intro.'), line(10.5, 60, '[QURAN:18:1-5]', true), line(60.5, 100, '[QURAN:18:6-10]', true), line(100.5, 300, 'After.')];
  const ctx = { durationSec: 300, lines: passage, pauses: [pause(10, 10.5), pause(60, 60.5), pause(100, 100.5), pause(169, 170), pause(239, 240)], quranSpans: quranSpansFromLines(passage) };
  assert.deepEqual(applyShortGuardrails({ startSec: 60.5, endSec: 240 }, ctx), { ok: false, reason: 'quran_too_long' }, 'widening to 229 s: dropped');
  const widened = applyShortGuardrails({ startSec: 60.5, endSec: 170 }, ctx);
  assert.equal(widened.ok && widened.startSec, 10.25, 'widening to 160 s: kept, starting before the passage');
  assert.deepEqual(widened.ok && widened.widened, ['quran']);
});

// --- Model answers --------------------------------------------------------------------------------

test('parseShortCandidates takes fenced JSON, mm:ss times, and drops items that break the rules', () => {
  const answer = '```json\n' + JSON.stringify({
    candidates: [
      { startSec: '12:31.4', endSec: '14:02', titleEn: 'Why we pray Duha', titleAr: 'لماذا نصلي الضحى', hookQuote: 'The Prophet advised three things', reason: 'self-contained answer', score: '92' },
      { startSec: 10, endSec: 70, titleEn: 'Verse', titleAr: '[QURAN:2:255] آية', hookQuote: 'x y z', reason: 'r', score: 50 },
      { startSec: 10, endSec: 70, titleEn: 'Visit https://spam', titleAr: 'عنوان', hookQuote: 'x y z', reason: 'r', score: 50 },
      { startSec: 80, endSec: 70, titleEn: 'Backwards', titleAr: 'عنوان', hookQuote: 'x y z', reason: 'r', score: 50 },
      { startSec: 10, endSec: 70, titleEn: 'Missing hook', titleAr: 'عنوان', reason: 'r', score: 50 },
    ],
  }) + '\n```';
  const out = parseShortCandidates(answer);
  assert.equal(out.length, 1);
  assert.equal(out[0]!.startSec, 751.4);
  assert.equal(out[0]!.endSec, 842);
  assert.equal(out[0]!.score, 92);
  // S6: control chars, newlines, and bidi overrides are stripped/collapsed from reason & hookQuote
  const sanitized = parseShortCandidates({
    candidates: [
      { startSec: 10, endSec: 70, titleEn: 'Clean title', titleAr: 'عنوان نظيف', hookQuote: 'Line one\n\u202Eline two', reason: 'Good\r\n\u200Breason', score: 80 },
    ],
  });
  assert.equal(sanitized[0]!.hookQuote, 'Line one line two');
  assert.equal(sanitized[0]!.reason, 'Good reason');
  assert.throws(() => parseShortCandidates('I cannot help with that'));
  assert.throws(() => parseShortCandidates({ suggestions: [] }));
});

test('timestamps round-trip and hooks must be real quotes', () => {
  assert.equal(formatTimestamp(751.44), '12:31.4');
  assert.equal(formatTimestamp(3723.05), '1:02:03.1');
  assert.equal(parseTimestamp('1:02:03.5'), 3723.5);
  assert.equal(parseTimestamp('75'), 75);
  assert.equal(parseTimestamp('soon'), null);
  assert.equal(hookAppearsIn('«الصبر نصف الإيمان»', 'قال: الصَّبرُ نصفُ الإيمانِ واليقين'), true);
  assert.equal(hookAppearsIn('Patience is HALF of faith', 'he said patience is half of faith, and certainty'), true);
  assert.equal(hookAppearsIn('a quote nobody said', 'patience is half of faith'), false);
});

test('audio signals: the pauses a clip sits in and its strongest emphasis', () => {
  const profile = { pauses: [pause(9.5, 10.2), pause(70, 71)], peaks: [{ startSec: 30, endSec: 32, zScore: 2.74, peakDb: -12 }, { startSec: 90, endSec: 91, zScore: 3, peakDb: -10 }] };
  assert.deepEqual(audioSignalsFor({ startSec: 10, endSec: 70.4 }, profile), [
    { kind: 'pause_before', atSec: 9.5, value: 0.7 },
    { kind: 'pause_after', atSec: 70, value: 1 },
    { kind: 'emphasis', atSec: 30, value: 2.7 },
  ]);
  assert.deepEqual(audioSignalsFor({ startSec: 10, endSec: 70 }, null), []);
});

test('queue payload guard and list query', () => {
  const payload = { runId: '1f0c1c6e-1111-4222-8333-944455556666', videoId: 'v1', channelId: 'c1', trigger: 'manual', transcript: { source: 'draft', language: 'ar', key: 'v1/drafts/ar.json' }, profileKey: null, durationSec: 3600, requestedAt: '2026-12-08T00:00:00Z' };
  assert.equal(isShortsSuggestPayload(payload), true);
  assert.equal(isShortsSuggestPayload({ ...payload, transcript: { ...payload.transcript, key: '../x' } }), false);
  assert.equal(isShortsSuggestPayload({ ...payload, trigger: 'backfill' }), false);
  assert.equal(isShortsSuggestPayload({ ...payload, durationSec: 0 }), false);
  assert.deepEqual(shortSuggestionListQuerySchema.parse({}), { status: 'new', sort: 'score', limit: 20 });
  assert.equal(shortSuggestionListQuerySchema.parse({ minSec: '60', maxSec: '120', sort: 'recent' }).minSec, 60);
  assert.equal(shortSuggestionListQuerySchema.safeParse({ minSec: '120', maxSec: '60' }).success, false);
  assert.equal(shortSuggestionListQuerySchema.safeParse({ status: 'superseded' }).success, false);
});
