import assert from 'node:assert/strict';
import test from 'node:test';
import { hasOverlongVideoTitle, shortVideoTitle, VIDEO_TITLE_MAX, videoTitleTooLong } from '../src/video-title.ts';

test('the cap is 1000 characters per language, counted in code points', () => {
  assert.equal(VIDEO_TITLE_MAX, 1000);
  assert.equal(videoTitleTooLong('س'.repeat(1000)), false);
  assert.equal(videoTitleTooLong('😀'.repeat(1000)), false);
  assert.equal(videoTitleTooLong('س'.repeat(1001)), true);
  assert.equal(videoTitleTooLong(null), false);
  assert.equal(hasOverlongVideoTitle({ title: 'ok', titleLocalized: { en: 'ok', ar: 'س'.repeat(1001) } }), true);
  assert.equal(hasOverlongVideoTitle({ title: 'ok' }), false);
});

test('a short display title ends at a word with an ellipsis and leaves ordinary titles alone', () => {
  assert.equal(shortVideoTitle('  One\n title '), 'One title');
  const cut = shortVideoTitle('word '.repeat(100), 22);
  assert.equal(cut, 'word word word word…');
  assert.equal([...shortVideoTitle('😀'.repeat(300))].length, 200);
});
