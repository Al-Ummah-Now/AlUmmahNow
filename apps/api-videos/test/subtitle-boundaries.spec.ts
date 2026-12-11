import assert from 'node:assert/strict';
import { it } from 'node:test';
import { SubtitleService } from '../src/lib/subtitles';
import { SubtitleConverter } from '../src/lib/subtitles/converter';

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

  // A named VTT cue (non-integer id like "1.0") with numeric speech "2" and no blank separator keeps both cues
  const namedNumericSpeech = 'WEBVTT\n\n1.0\n00:00:00.000 --> 00:00:01.000\n2\n00:00:01.000 --> 00:00:02.000\nNext';
  const namedResult = converter.parseAndValidate(namedNumericSpeech);
  assert.equal(namedResult.validation.valid, true);
  assert.deepEqual(namedResult.data.cues, [
    { id: '1.0', startTime: 0, endTime: 1, text: '2' },
    { startTime: 1, endTime: 2, text: 'Next' },
  ]);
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
    assert.equal(tooLong.validation.valid, false, c.name);
    assert.match(tooLong.validation.errors[0]?.message ?? '', /^Text too long for cue 2: 10001/, c.name);
    assert.equal(tooLong.validation.errors[0]?.cueIndex, 1, c.name);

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

it('enforces the original 10,000-character limit on individual cues', () => {
  const check = (n: number) => converter.parseAndValidate(`00:00:00 --> 00:00:01\n${'x'.repeat(n)}`).validation;
  assert.equal(check(10000).valid, true);
  assert.match(check(10001).errors[0].message, /Text too long for cue 1: 10001/);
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
