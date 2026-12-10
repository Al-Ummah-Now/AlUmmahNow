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

it('rejects malformed adjacent timings and empty cues', () => {
  for (const clock of ['00:00:00.1234', '00:00:60', '00:60:00', '00:00:0x', 'broken', '-00:00:01']) {
    const result = converter.parseAndValidate(`1\n00:00:00 --> 00:00:01\none\n2\n${clock} --> 00:00:10\ntwo`);
    assert.equal(result.validation.errors[0]?.cueIndex, 1, clock);
  }
  assert.equal(converter.parseAndValidate('00:00:00 --> 00:00:01\n00:00:02 --> 00:00:03\ntwo').validation.valid, false);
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
