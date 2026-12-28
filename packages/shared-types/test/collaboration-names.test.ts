/** The channels of a video in one line (AUN-958, R11). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { joinedChannelNames } from '../src/collaborations.ts';

const many = (n: number, first: string) => [first, ...Array.from({ length: n }, (_, i) => `x${i}`)];

test('English: one, two, more', () => {
  assert.equal(joinedChannelNames([], 'en'), '');
  assert.equal(joinedChannelNames(['A'], 'en'), 'A');
  assert.equal(joinedChannelNames(['A', 'B'], 'en'), 'A and B');
  assert.equal(joinedChannelNames(many(3, 'A'), 'en'), 'A and 3 more');
});

test('Arabic: «و» joins an Arabic word, and the noun follows the count', () => {
  assert.equal(joinedChannelNames(['قناة أ'], 'ar'), 'قناة أ');
  assert.equal(joinedChannelNames(['قناة أ', 'بيان'], 'ar'), 'قناة أ وبيان');
  assert.equal(joinedChannelNames(['قناة أ', 'Bayan'], 'ar'), 'قناة أ و Bayan');
  assert.equal(joinedChannelNames(many(2, 'أ'), 'ar'), 'أ وقناتان أخريان');
  assert.equal(joinedChannelNames(many(3, 'أ'), 'ar'), 'أ و٣ قنوات أخرى');
  assert.equal(joinedChannelNames(many(10, 'أ'), 'ar'), 'أ و١٠ قنوات أخرى');
  assert.equal(joinedChannelNames(many(11, 'أ'), 'ar'), 'أ و١١ قناة أخرى');
});
