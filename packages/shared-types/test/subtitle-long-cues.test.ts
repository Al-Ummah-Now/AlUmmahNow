import assert from 'node:assert/strict';
import { it } from 'node:test';
import { MAX_SUBTITLE_CUES, parseCueFile, validateParsedCues } from '../src/subtitle-parser/index.ts';

for (const newline of ['\n', '\r\n', '\r']) {
  for (const separator of [[], [' \t']]) {
    it(`reads distinct SRT cues with ${JSON.stringify({ newline, separator })}`, () => {
      const data = parseCueFile([
        '\uFEFF1', '00:00:01,000 --> 00:00:02.000', 'word '.repeat(1200).trim(),
        ...separator, '2', '00:00:02.000 --> 00:00:03,000', 'word '.repeat(1200).trim(),
      ].join(newline), 'srt');
      assert.deepEqual(data.cues.map(cue => [cue.id, cue.text.length]), [['1', 5999], ['2', 5999]]);
    });
  }
}

for (const [id, start, end] of [
  ['٢', '٠٠:٠٠:٠٢,٠٠٠', '٠٠:٠٠:٠٣,٠٠٠'],
  ['۲', '۰۰:۰۰:۰۲,۰۰۰', '۰۰:۰۰:۰۳,۰۰۰'],
  ['２', '００:００:０２.０００', '００:００:０３.０００'],
]) {
  it(`normalizes localized digits in cue ${id} while preserving speech`, () => {
    const data = parseCueFile(`1\n00:00:01,000 --> 00:00:02,000\nالفصل ١\n${id}\n${start} --> ${end}\nالفصل ٢`, 'srt');
    assert.deepEqual(data.cues.map(cue => [cue.id, cue.startTime, cue.endTime, cue.text]), [
      ['1', 1, 2, 'الفصل ١'], ['2', 2, 3, 'الفصل ٢'],
    ]);
  });
}

for (const phrase of ['This is a sentence. Here is another clause, with more words.', 'هذا سؤال؟ هذا جواب، ثم تأتي جملة أخرى؛ وهنا تنتهي.']) {
  it(`splits a transcript at readable boundaries (${phrase})`, () => {
    const speech = Array.from({ length: 300 }, () => phrase).join(' ');
    const data = parseCueFile(`1\n00:00:01,000 --> 00:20:01,000\n${speech}`, 'srt');
    assert.equal(data.longCuesSplit, 1);
    assert.ok(validateParsedCues(data).valid);
    assert.ok(data.cues.length > 2);
    assert.equal(data.cues.map(cue => cue.text).join(' '), speech);
    let elapsedText = 0;
    let previousEnd = 1;
    for (const cue of data.cues) {
      assert.equal(cue.startTime, previousEnd);
      assert.ok(cue.endTime > cue.startTime);
      assert.match(cue.text, /[.!?،؛؟,]$/u);
      elapsedText += cue.text.length;
      const totalText = speech.length - data.cues.length + 1;
      assert.ok(Math.abs(cue.endTime - (1 + 1200 * elapsedText / totalText)) <= 0.001);
      previousEnd = cue.endTime;
    }
    assert.equal(previousEnd, 1201);
  });
}

it('keeps a single long word and a cue with only one millisecond intact', () => {
  for (const [end, speech] of [['01,000', 'x'.repeat(10904)], ['00,001', 'word '.repeat(2181).trim()]]) {
    const data = parseCueFile(`00:00:00,000 --> 00:00:${end}\n${speech}`, 'srt');
    assert.equal(data.longCuesSplit, undefined);
    assert.equal(data.cues[0].text, speech);
    assert.ok(validateParsedCues(data).valid);
  }
});

it('enforces the shared cue count limit', () => {
  const cue = { startTime: 0, endTime: 1, text: 'speech' };
  const result = validateParsedCues({ cues: Array.from({ length: MAX_SUBTITLE_CUES + 1 }, () => cue) });
  assert.equal(result.valid, false);
  assert.match(result.errors[0].message, new RegExp(`Subtitle file exceeds ${MAX_SUBTITLE_CUES} cues`));
});
