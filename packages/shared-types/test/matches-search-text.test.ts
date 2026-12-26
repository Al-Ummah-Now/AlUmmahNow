import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesSearchText } from '../src/search/normalize.ts';

test('every word starts a word of the texts, Arabic folded, with or without the article', () => {
  const texts = ['Tafsir of Al-Kahf', null, 'تَفْسِيرُ سورة الكهف ١٨', undefined];
  for (const q of ['tafsir', 'KAHF taf', 'تفسير', 'سوره', 'كهف', 'الكهف', '18', '١٨', 'tafsir سورة']) assert.equal(matchesSearchText(q, ...texts), true, q);
  for (const q of ['afsir', 'tafsir baqarah', 'البقرة', '', '  ', '%', null]) assert.equal(matchesSearchText(q, ...texts), false, String(q));
  assert.equal(matchesSearchText('الله', 'رسول الله'), true);
  assert.equal(matchesSearchText('noor'), false);
});
