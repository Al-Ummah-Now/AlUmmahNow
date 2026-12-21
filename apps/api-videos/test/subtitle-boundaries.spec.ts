import assert from 'node:assert/strict';
import { it } from 'node:test';
import { SubtitleService } from '../src/lib/subtitles';
import { SubtitleConverter } from '../src/lib/subtitles/converter';
import { findTimingOverlaps } from '../src/lib/subtitles/parser';

const converter = new SubtitleConverter();

it('imports a separatorless SRT larger than the single-cue limit and preserves each cue', async () => {
  const stamp = (i: number) => `0:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')},000`;
  const body = (i: number) => `Line ${i} ${'x'.repeat(100)}`;
  const content = Array.from({ length: 120 }, (_, i) => `${i + 1}\n${stamp(i)} --> ${stamp(i + 1)}\n${body(i)}`).join('\n');
  const result = await new SubtitleService().processSubtitle(content, 'en', 'owner');
  assert.equal(result.originalFormat, 'srt');
  const { data } = converter.parseAndValidate(result.webvttContent);
  assert.deepEqual(data.cues, Array.from({ length: 120 }, (_, i) => ({
    id: String(i + 1), startTime: i, endTime: i + 1, text: body(i),
  })));
});

it('keeps paragraphs and standalone numbers in speech across mixed separators', () => {
  const content = '\uFEFF1\r0:00:00 --> 0:00:01.2\rfirst\r\n \t \nparagraph\r42\r\u200b\n2\r0:00:01.20 --> 0:00:02 X1:10 X2:90\rsecond';
  const result = converter.parseAndValidate(content);
  assert.equal(result.format, 'srt');
  assert.equal(result.validation.valid, true);
  assert.deepEqual(result.data.cues, [
    { id: '1', startTime: 0, endTime: 1.2, text: 'first paragraph 42' },
    { id: '2', startTime: 1.2, endTime: 2, text: 'second' },
  ]);
});

it('reads unnumbered cues with numeric speech and no blank separator', () => {
  const { data } = converter.parseAndValidate('00:00:00 --> 00:00:01\nAnswer\n42\n00:00:01 --> 00:00:02\n34');
  assert.deepEqual(data.cues.map(c => c.text), ['Answer 42', '34']);
});

it('reads VTT metadata, named cues, short clocks and settings without copying metadata into speech', () => {
  const content = 'WEBVTT\rKind: captions\r\rNOTE example\r00:01 --> 00:02\rhidden\r\rfirst\r00:01.2 --> 00:03 line:90% align:end\rone\r00:02 --> 00:04.34\rtwo\r\rSTYLE\r::cue { color: red }';
  const result = converter.parseAndValidate(content);
  assert.deepEqual(result.data.metadata, { Kind: 'captions' });
  assert.deepEqual(result.data.cues, [
    { id: 'first', startTime: 1.2, endTime: 3, text: 'one', line: 90, align: 'end' },
    { startTime: 2, endTime: 4.34, text: 'two' },
  ]);
  assert.equal(result.validation.valid, true);
  assert.equal(result.validation.warnings?.length, 1);
});

it('reads adjacent SBV time pairs', () => {
  const { data, format } = converter.parseAndValidate('0:00:00.1,0:00:02\rone\r0:00:02, 0:00:03.45\rtwo');
  assert.equal(format, 'sbv');
  assert.deepEqual(data.cues, [
    { startTime: 0.1, endTime: 2, text: 'one' },
    { startTime: 2, endTime: 3.45, text: 'two' },
  ]);
});

it('rejects malformed adjacent timings, all-empty files, invalid-timing empty cues, and stripped-only cues', () => {
  for (const clock of ['00:00:00.1234', '00:00:60', '00:60:00', '00:00:0x', 'broken', '-00:00:01']) {
    const result = converter.parseAndValidate(`1\n00:00:00 --> 00:00:01\none\n2\n${clock} --> 00:00:10\ntwo`);
    assert.equal(result.validation.errors[0]?.cueIndex, 1, clock);
  }
  // All-empty cue file has zero usable cues
  const allEmpty = converter.parseAndValidate('1\n00:00:00,000 --> 00:00:01,000\n \n\n2\n00:00:02,000 --> 00:00:03,000\n');
  assert.equal(allEmpty.validation.valid, false);
  assert.match(allEmpty.validation.errors[0]?.message ?? '', /contains no cues/);

  // Empty cue with impossible timing is still rejected
  const badEmpty = converter.parseAndValidate('1\n00:00:05,000 --> 00:00:01,000\n\n2\n00:00:06,000 --> 00:00:08,000\ntwo');
  assert.equal(badEmpty.validation.valid, false);
  assert.match(badEmpty.validation.errors[0]?.message ?? '', /Invalid timing for cue 1/);

  // Cue whose only content was stripped markup (e.g. a lone <script> block) is still rejected
  const strippedOnly = converter.parseAndValidate('1\n00:00:00,000 --> 00:00:01,000\n<script>alert(1)</script>\n\n2\n00:00:02,000 --> 00:00:03,000\ntwo');
  assert.equal(strippedOnly.validation.valid, false);
  assert.match(strippedOnly.validation.errors[0]?.message ?? '', /Empty text for cue 1/);
});

it('skips blank and whitespace-only spacer cues across SRT, VTT, and SBV (YouTube/yt-dlp exports)', async () => {
  const srtWithSpacers = [
    '1',
    '00:00:01,160 --> 00:00:07,560',
    'First line.',
    '',
    '2',
    '00:00:07,560 --> 00:00:10,000',
    ' ',
    '',
    '3',
    '00:00:10,000 --> 00:00:14,000',
    '',
    '4',
    '00:00:14,000 --> 00:00:18,000',
    'Second line.',
    '5',
    '00:00:18,000 --> 00:00:20,000',
    '6',
    '00:00:20,000 --> 00:00:24,000',
    'Third line.',
  ].join('\n');
  const srtResult = await new SubtitleService().processSubtitle(srtWithSpacers, 'en', 'owner');
  assert.equal(srtResult.originalFormat, 'srt');
  assert.deepEqual(
    converter.parseAndValidate(srtResult.webvttContent).data.cues.map((c) => c.text),
    ['First line.', 'Second line.', 'Third line.'],
  );

  const vttWithSpacers = 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n \n\n00:00:01.000 --> 00:00:02.000\nHello';
  const vttResult = converter.parseAndValidate(vttWithSpacers);
  assert.equal(vttResult.validation.valid, true);
  assert.deepEqual(vttResult.data.cues.map((c) => c.text), ['Hello']);

  const sbvWithSpacers = '0:00:00.000,0:00:01.000\n \n\n0:00:01.000,0:00:02.000\nHello';
  const sbvResult = converter.parseAndValidate(sbvWithSpacers);
  assert.equal(sbvResult.validation.valid, true);
  assert.deepEqual(sbvResult.data.cues.map((c) => c.text), ['Hello']);

  // Longer separatorless numbered track with an empty cue in the middle skips only the empty cue
  const separatorlessMiddleEmpty = [
    '1', '00:00:00,000 --> 00:00:01,000', 'One',
    '2', '00:00:01,000 --> 00:00:02,000',
    '3', '00:00:02,000 --> 00:00:03,000', 'Three',
    '4', '00:00:03,000 --> 00:00:04,000', 'Four',
    '5', '00:00:04,000 --> 00:00:05,000', 'Five',
  ].join('\n');
  const seqRes = converter.parseAndValidate(separatorlessMiddleEmpty);
  assert.equal(seqRes.validation.valid, true);
  assert.deepEqual(seqRes.data.cues.map((c) => c.text), ['One', 'Three', 'Four', 'Five']);

  // Separatorless numbered track starting with an empty cue skips cue 1 once 2 -> 3 confirms numbering
  const separatorlessFirstEmpty = [
    '1', '00:00:00,000 --> 00:00:01,000',
    '2', '00:00:01,000 --> 00:00:02,000', 'Two',
    '3', '00:00:02,000 --> 00:00:03,000', 'Three',
  ].join('\n');
  const firstEmptyRes = converter.parseAndValidate(separatorlessFirstEmpty);
  assert.equal(firstEmptyRes.validation.valid, true);
  assert.deepEqual(firstEmptyRes.data.cues.map((c) => c.text), ['Two', 'Three']);

  // Named (non-integer) and integer-ID cues with numeric speech "2" and no blank separator keep both cues
  for (const [label, sample] of [
    ['VTT named 1.0', 'WEBVTT\n\n1.0\n00:00:00.000 --> 00:00:01.000\n2\n00:00:01.000 --> 00:00:02.000\nNext'],
    ['VTT integer 1', 'WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.000\n2\n00:00:01.000 --> 00:00:02.000\nNext'],
    ['SRT integer 1', '1\n00:00:00,000 --> 00:00:01,000\n2\n00:00:01,000 --> 00:00:02,000\nNext'],
  ] as const) {
    const res = converter.parseAndValidate(sample);
    assert.equal(res.validation.valid, true, label);
    assert.deepEqual(res.data.cues.map((c) => c.text), ['2', 'Next'], label);
  }
});

it('preserves original source cue numbers in diagnostics when earlier spacer cues are skipped', async () => {
  const cases = [
    {
      name: 'srt',
      badTiming: '1\n00:00:01,000 --> 00:00:02,000\n \n\n2\n00:00:07,000 --> 00:00:06,000\nSecond',
      stripped: '1\n00:00:01,000 --> 00:00:02,000\n \n\n2\n00:00:03,000 --> 00:00:04,000\n<script>x</script>',
      tooLong: `1\n00:00:01,000 --> 00:00:02,000\n \n\n2\n00:00:03,000 --> 00:00:04,000\n${'a'.repeat(10001)}`,
      brokenAdjacent: '1\n00:00:01,000 --> 00:00:02,000\n\n2\n00:00:60,000 --> 00:00:06,000\nSecond',
      overlap: '1\n00:00:00,000 --> 00:00:01,000\n \n\n2\n00:00:02,000 --> 00:00:05,000\nTwo\n\n3\n00:00:04,000 --> 00:00:06,000\nThree',
    },
    {
      name: 'vtt',
      badTiming: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n \n\n00:00:07.000 --> 00:00:06.000\nSecond',
      stripped: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n \n\n00:00:03.000 --> 00:00:04.000\n<script>x</script>',
      tooLong: `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n \n\n00:00:03.000 --> 00:00:04.000\n${'a'.repeat(10001)}`,
      brokenAdjacent: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n\n00:00:60.000 --> 00:00:06.000\nSecond',
      overlap: 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n \n\n00:00:02.000 --> 00:00:05.000\nTwo\n\n00:00:04.000 --> 00:00:06.000\nThree',
    },
    {
      name: 'sbv',
      badTiming: '0:00:01.000,0:00:02.000\n \n\n0:00:07.000,0:00:06.000\nSecond',
      stripped: '0:00:01.000,0:00:02.000\n \n\n0:00:03.000,0:00:04.000\n<script>x</script>',
      tooLong: `0:00:01.000,0:00:02.000\n \n\n0:00:03.000,0:00:04.000\n${'a'.repeat(10001)}`,
      brokenAdjacent: '0:00:01.000,0:00:02.000\n\n0:00:60.000,0:00:06.000\nSecond',
      overlap: '0:00:00.000,0:00:01.000\n \n\n0:00:02.000,0:00:05.000\nTwo\n\n0:00:04.000,0:00:06.000\nThree',
    },
  ];
  for (const c of cases) {
    const timing = converter.parseAndValidate(c.badTiming);
    assert.equal(timing.validation.valid, false, c.name);
    assert.equal(timing.validation.errors[0]?.message, 'Invalid timing for cue 2: start=7s, end=6s', c.name);
    assert.equal(timing.validation.errors[0]?.cueIndex, 1, c.name);
    await assert.rejects(new SubtitleService().processSubtitle(c.badTiming, 'en', 'owner'), /Invalid timing for cue 2: start=7s, end=6s/);

    const stripped = converter.parseAndValidate(c.stripped);
    assert.equal(stripped.validation.valid, false, c.name);
    assert.equal(stripped.validation.errors[0]?.message, 'Empty text for cue 2', c.name);
    assert.equal(stripped.validation.errors[0]?.cueIndex, 1, c.name);

    const tooLong = converter.parseAndValidate(c.tooLong);
    assert.equal(tooLong.validation.valid, true, c.name);
    assert.equal(tooLong.data.cues[0].text.length, 10001, c.name);

    const broken = converter.parseAndValidate(c.brokenAdjacent);
    assert.equal(broken.validation.valid, false, c.name);
    assert.match(broken.validation.errors[0]?.message ?? '', /^Invalid timing for cue 2:/, c.name);
    assert.equal(broken.validation.errors[0]?.cueIndex, 1, c.name);

    const overlap = converter.parseAndValidate(c.overlap);
    assert.equal(overlap.validation.valid, true, c.name);
    assert.equal(overlap.validation.warnings?.[0]?.message, 'Timing overlap between cues 2 and 3', c.name);
    assert.equal(overlap.validation.warnings?.[0]?.cueIndex, 1, c.name);
  }
});

it('allows long words that cannot be split at a word boundary', () => {
  const check = (n: number) => converter.parseAndValidate(`00:00:00 --> 00:00:01\n${'x'.repeat(n)}`).validation;
  assert.equal(check(10000).valid, true);
  assert.equal(check(10001).valid, true);
});

for (const header of ['', 'WEBVTT\n\n']) {
  it(`keeps a number and partial arrow range in ${header ? 'VTT' : 'SRT'} speech`, () => {
    const { data, validation } = converter.parseAndValidate(header +
      '1\n00:00 --> 00:02\nSchedule\n2026\n12:30 --> lunch\n2\n00:02 --> 00:04\nAfternoon');
    assert.equal(validation.valid, true);
    // The existing text sanitizer removes the angle bracket from speech.
    assert.deepEqual(data.cues.map(c => [c.id, c.text]), [
      ['1', 'Schedule 2026 12:30 -- lunch'], ['2', 'Afternoon'],
    ]);
  });
}

it('keeps a clock followed by comma-separated speech in SBV text', () => {
  const { data, validation } = converter.parseAndValidate('0:00:00,0:00:02\n0:00:01, then pause\n0:00:02,0:00:04\nResume');
  assert.equal(validation.valid, true);
  assert.deepEqual(data.cues.map(c => c.text), ['0:00:01, then pause', 'Resume']);
});

it('keeps Quran verse references (2:255, 3:18, punctuated, and ranges) in SBV speech while still rejecting broken SBV timings', () => {
  for (const refLine of [
    '2:255, 3:18',
    '2:255, 3:18.',
    '2:255-257, 3:18',
    '2:255-257, 3:18-20.',
    '2:255-2:257, 112:1',
    '112:1, 113:1-113:5',
    '112:1, 113:1-113:5…',
    '112:1, 113:1-113:5...',
    '112:1, 113:1-113:5؟',
    '112:1, 113:1-113:5?!',
  ]) {
    const validSbv = `0:00:00.000,0:00:03.000\nRead Surah Al-Baqarah\n${refLine}\n\n0:00:03.000,0:00:06.000\nNext verse`;
    const ok = converter.parseAndValidate(validSbv);
    assert.equal(ok.format, 'sbv', refLine);
    assert.equal(ok.validation.valid, true, refLine);
    assert.deepEqual(ok.data.cues.map((c) => c.text), [`Read Surah Al-Baqarah ${refLine}`, 'Next verse'], refLine);
  }

  for (const brokenLine of [
    '0:00:05.000,0:00:0x.000',
    '0:00:05.000,0::06.000',
    '0:00:05.000,:00:06.000',
    '0:00:05.000,::06.000',
    '0:00:05.000,:06.000',
    ':00:05.000,0:00:06.000',
    '0:00:05:000,0:00:06:000',
    '0:00:05.000,0:00:-06.000',
    '0:00:05.000,0:00:06-000',
    '0:00:05.000,0:06.000',
    '0:05.000,0:06.000',
  ]) {
    const brokenSbv = `0:00:00.000,0:00:03.000\nFine\n\n${brokenLine}\nBroken`;
    const bad = converter.parseAndValidate(brokenSbv);
    assert.equal(bad.validation.valid, false, brokenLine);
    assert.equal(bad.validation.errors[0]?.cueIndex, 1, brokenLine);
  }
  // A track has no length limit: hour 100 is a time like any other (owner 2026-12-20)
  const late = converter.parseAndValidate('0:00:00.000,0:00:03.000\nFine\n\n100:00:00.000,100:00:01.000\nLate');
  assert.equal(late.validation.valid, true);
  assert.equal(late.data.cues[1]?.startTime, 360_000);
});

it('skips harmless formatting-only and 0ms spacer cues across SRT, VTT, and SBV while rejecting dangerous markup', async () => {
  const srt = [
    '1', '00:00:00,000 --> 00:00:01,000', '<c.colorCCCCCC> </c>', '',
    '2', '00:00:01,000 --> 00:00:01,000', ' ', '',
    '3', '00:00:01,000 --> 00:00:02,000', '<i></i><B> </B><FONT COLOR="#FFFFFF"> </FONT>', '',
    '4', '00:00:02,000 --> 00:00:02,000', '<00:00:02.000><c> </c>', '',
    '5', '00:00:02,000 --> 00:00:03,000', '>>', '',
    '6', '00:00:03,000 --> 00:20:03,000', ' ', '',
    '7', '00:20:03,000 --> 00:20:06,000', 'Real speech.',
  ].join('\n');
  const out = await new SubtitleService().processSubtitle(srt, 'en', 'owner');
  assert.deepEqual(converter.parseAndValidate(out.webvttContent).data.cues.map((c) => c.text), ['Real speech.']);

  const vtt = [
    'WEBVTT', '',
    '00:00:00.000 --> 00:00:00.000', '<v.loud Speaker></v>', '',
    '00:00:01.000 --> 00:00:02.000', '<00:00:01.200>', '',
    '00:00:02.000 --> 00:00:04.000', 'Spoken VTT',
  ].join('\n');
  const vttOut = converter.parseAndValidate(vtt);
  assert.equal(vttOut.validation.valid, true);
  assert.deepEqual(vttOut.data.cues.map((c) => c.text), ['Spoken VTT']);

  const sbv = '0:00:00.000,0:00:00.000\n<i> </i>\n\n0:00:01.000,0:00:03.000\nSpoken SBV';
  const sbvOut = converter.parseAndValidate(sbv);
  assert.equal(sbvOut.validation.valid, true);
  assert.deepEqual(sbvOut.data.cues.map((c) => c.text), ['Spoken SBV']);

  // Bidi-wrapped formatting spacers are detected as spacers (not kept as invisible-only speech)
  const bidiOnlyFormatting = converter.parseAndValidate('1\n00:00:00,000 --> 00:00:01,000\n\u202B<i></i>\u202C');
  assert.equal(bidiOnlyFormatting.validation.valid, false);
  assert.match(bidiOnlyFormatting.validation.errors[0]?.message ?? '', /contains no cues/);

  const longBidiChevronSpacer = converter.parseAndValidate('1\n00:00:00,000 --> 00:11:00,000\n\u200E>>\n\n2\n00:11:00,000 --> 00:11:03,000\nSpoken');
  assert.equal(longBidiChevronSpacer.validation.valid, true);
  assert.deepEqual(longBidiChevronSpacer.data.cues.map((c) => c.text), ['Spoken']);

  // Non-allowlisted markup stripped to empty (even when wrapped in bidi marks) MUST still be rejected with the original cue number
  for (const payload of ['<script>alert(1)</script>', '\u202B<script>alert(1)</script>\u202C', '<style>body{}</style>', '<img src=x onerror=alert(1)>', '<>']) {
    const res = converter.parseAndValidate(`1\n00:00:00,000 --> 00:00:01,000\n \n\n2\n00:00:01,000 --> 00:00:02,000\n${payload}\n\n3\n00:00:02,000 --> 00:00:03,000\nValid`);
    assert.equal(res.validation.valid, false, payload);
    assert.equal(res.validation.errors[0]?.message, 'Empty text for cue 2', payload);
  }
});

it('repairs isolated zero-duration speech cues in mixed valid files to 1ms with a warning, while rejecting all-zero files', async () => {
  const mixed = [
    '1', '00:00:00,000 --> 00:00:01,000', ' ', '',
    '2', '00:00:01,000 --> 00:00:03,000', 'First line', '',
    '3', '00:00:03,450 --> 00:00:03,450', 'Quick flash', '',
    '4', '00:00:04,000 --> 00:00:06,000', 'Last line',
  ].join('\n');
  const parsed = converter.parseAndValidate(mixed);
  assert.equal(parsed.validation.valid, true);
  assert.deepEqual(parsed.data.cues.map((c) => [c.startTime, c.endTime, c.text]), [
    [1, 3, 'First line'],
    [3.45, 3.451, 'Quick flash'],
    [4, 6, 'Last line'],
  ]);
  assert.deepEqual(parsed.validation.warnings, [
    { type: 'timing', message: 'Zero-duration cue 3 extended to 1ms', cueIndex: 2 },
  ]);
  const processed = await new SubtitleService().processSubtitle(mixed, 'en', 'owner');
  assert.ok(processed.webvttContent.includes('00:00:03.450 --> 00:00:03.451\nQuick flash'));

  // All-zero-duration file has no valid positive-duration cues and still fails validation
  const allZero = '1\n00:00:01,000 --> 00:00:01,000\nA\n\n2\n00:00:02,000 --> 00:00:02,000\nB';
  const bad = converter.parseAndValidate(allZero);
  assert.equal(bad.validation.valid, false);
  assert.match(bad.validation.errors[0]?.message ?? '', /Invalid timing for cue 1/);

  // Zero-duration repair at any time: a track has no length limit (round-trippable & accepted by captionCuesFromVtt)
  const atMaxRepairable = '1\n00:00:00,000 --> 00:00:01,000\nOk\n\n2\n23:59:59,999 --> 23:59:59,999\nEdge';
  const edgeOut = await new SubtitleService().processSubtitle(atMaxRepairable, 'en', 'owner');
  const edgeReparsed = converter.parseAndValidate(edgeOut.webvttContent);
  assert.equal(edgeReparsed.validation.valid, true);
  assert.equal(edgeReparsed.data.cues.length, 2);

  for (const late of ['24:00:00,000 --> 24:00:00,000', '99:59:59,999 --> 99:59:59,999']) {
    const repaired = converter.parseAndValidate(`1\n00:00:00,000 --> 00:00:01,000\nOk\n\n2\n${late}\nLate`);
    assert.equal(repaired.validation.valid, true, late);
    assert.equal(repaired.data.cues.length, 2, late);
  }
});

it('stops enumerating overlaps once the cap is reached', () => {
  const cues = Array.from({ length: 40 }, (_, i) => ({ startTime: 0, endTime: 10, text: `Cue ${i}` }));
  assert.equal(findTimingOverlaps(cues, 5).length, 5);
  assert.equal(findTimingOverlaps(cues).length, (40 * 39) / 2);
});

it('preserves allowlisted caption sound annotations like <music> and <applause> as safe bracketed text', async () => {
  const srt = '1\n00:00:00,000 --> 00:00:02,000\n<music>\n\n2\n00:00:02,000 --> 00:00:04,000\n<i><applause></i> and <laughter>';
  const out = await new SubtitleService().processSubtitle(srt, 'en', 'owner');
  assert.deepEqual(
    converter.parseAndValidate(out.webvttContent).data.cues.map((c) => c.text),
    ['[music]', '[applause] and [laughter]'],
  );
  assert.doesNotMatch(out.webvttContent, /</);
  for (const cue of converter.parseAndValidate(out.webvttContent).data.cues) {
    assert.doesNotMatch(cue.text, /[<>]/);
  }
});

it('uses integer-millisecond duration math up to 10 minutes (600s) and rejects 600.001s', () => {
  // Exact 300s boundary that previously failed IEEE-754 float subtraction (512.003 - 212.003 = 300.00000000000006)
  const boundary300 = converter.parseAndValidate('1\n00:03:32,003 --> 00:08:32,003\nExact 5 minutes');
  assert.equal(boundary300.validation.valid, true);

  // Exact 10-minute (600s) boundary matches CAPTION_LIMITS.cueMaxMs
  const boundary600 = converter.parseAndValidate('1\n00:00:00,000 --> 00:10:00,000\nLong quiet screen');
  assert.equal(boundary600.validation.valid, true);

  // 1 ms past 10 minutes is rejected
  const over600 = converter.parseAndValidate('1\n00:00:00,000 --> 00:10:00,001\nToo long');
  assert.equal(over600.validation.valid, false);
  assert.match(over600.validation.errors[0]?.message ?? '', /Invalid timing for cue 1/);
});

it('accepts Arabic bidi control marks on structural timing lines and rejects NUL bytes globally', async () => {
  const bidiSrt = '\u202B1\u202C\n\u206700:00:01,000 --> 00:00:03,000\u2069\n\u202Bبسم الله الرحمن الرحيم\u202C';
  const ok = await new SubtitleService().processSubtitle(bidiSrt, 'ar', 'owner');
  assert.equal(ok.originalFormat, 'srt');
  assert.ok(ok.webvttContent.includes('بسم الله الرحمن الرحيم'));

  const nulInsideValidSrt = '1\n00:00:01,000 --> 00:00:02,000\nHello\0world';
  await assert.rejects(
    new SubtitleService().processSubtitle(nulInsideValidSrt, 'en', 'owner'),
    /NUL bytes.*UTF-16.*UTF-8/,
  );
});

it('skips line-break-only (<br>, <br/>, <br />) spacer cues and accepts real-world YouTube VTT, SRT, and SBV fixtures', async () => {
  const brSpacersSrt = [
    '1', '00:00:00,000 --> 00:00:01,000', '<br>', '',
    '2', '00:00:01,000 --> 00:00:02,000', '<br/>', '',
    '3', '00:00:02,000 --> 00:00:03,000', '<font color="#FFFFFF"><br /></font>', '',
    '4', '00:00:03,000 --> 00:00:05,000', 'Spoken line',
  ].join('\n');
  const brSrtOut = await new SubtitleService().processSubtitle(brSpacersSrt, 'en', 'owner');
  assert.deepEqual(converter.parseAndValidate(brSrtOut.webvttContent).data.cues.map((c) => c.text), ['Spoken line']);

  const youtubeAutoVtt = [
    '\uFEFFWEBVTT',
    'Kind: captions',
    'Language: ar',
    '',
    'NOTE Exported by yt-dlp',
    '',
    'STYLE',
    '::cue {',
    '  background-color: black;',
    '}',
    '',
    'REGION',
    'id:scroll',
    'width:100%',
    '',
    '00:00:00.120 --> 00:00:02.450 align:start position:0%',
    '',
    'بسم<00:00:00.480><c> الله</c><00:00:00.900><c> الرحمن</c>',
    '',
    '00:00:02.450 --> 00:00:02.460 align:start position:0%',
    '<br />',
    '',
    '00:00:02.460 --> 00:00:05.100 align:start position:0% line:84%',
    'الحمد<00:00:03.000><c> لله</c>',
  ].join('\r\n');
  const ytOut = await new SubtitleService().processSubtitle(youtubeAutoVtt, 'ar', 'owner');
  assert.equal(ytOut.originalFormat, 'vtt');
  assert.deepEqual(
    converter.parseAndValidate(ytOut.webvttContent).data.cues.map((c) => c.text),
    ['بسم الله الرحمن', 'الحمد لله'],
  );

  const oddSrt = '\uFEFF1\n0:00:01.5-->0:00:03.25 X1:40 X2:600\nFirst line\n\nSecond line\n2\n00:03 --> 00:05\nThird line';
  const oddSrtOut = await new SubtitleService().processSubtitle(oddSrt, 'en', 'owner');
  assert.equal(oddSrtOut.originalFormat, 'srt');
  assert.deepEqual(
    converter.parseAndValidate(oddSrtOut.webvttContent).data.cues.map((c) => c.text),
    ['First line Second line', 'Third line'],
  );

  const sbvFixture = '\uFEFF0:00:00.000 , 0:00:03.500\nمرحبا بكم\n\n0:00:03.500,0:00:07.120\nالسطر الأول\nالسطر الثاني';
  const sbvOut = await new SubtitleService().processSubtitle(sbvFixture, 'ar', 'owner');
  assert.equal(sbvOut.originalFormat, 'sbv');
  assert.deepEqual(
    converter.parseAndValidate(sbvOut.webvttContent).data.cues.map((c) => c.text),
    ['مرحبا بكم', 'السطر الأول السطر الثاني'],
  );
});
