import test from 'node:test';
import assert from 'node:assert/strict';
import { captionCuesFromVtt, validateCaptionCues } from '@al-ummah/shared-types';
import { formatTimestamp } from '../src/lib/subtitles/parser';

test('a 6,001-cue Arabic lecture can become a draft without losing speech or timing', () => {
  const lines = Array.from({ length: 6001 }, (_, i) =>
    `${formatTimestamp(i)} --> ${formatTimestamp(i + 1)}\nدرس اليوم\n`);
  const track = 'WEBVTT\n\n' + lines.join('\n');
  assert.ok(Buffer.byteLength(track) < 1024 * 1024);
  const result = validateCaptionCues(captionCuesFromVtt(track));
  assert.ok(result.ok);
  assert.equal(result.cues.length, 6001);
  assert.equal(result.cues[6000].endMs, 6001000);
});
