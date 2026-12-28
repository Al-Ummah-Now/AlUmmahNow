import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QuranIndex } from '../src/quran.ts';
import { tagKey } from '../src/tags.ts';
import {
  isQuranText, isVideoSuggestPayload, mergeVideoTags, readVideoTags, readVideoText, suggestFromTranscript, videoSuggestHash, videoSuggestSections,
  videoTagsMessage, VIDEO_TAG_LIMIT, type VideoTagSource, type VideoTagSuggestion,
} from '../src/video-suggestions.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/suggest-from-transcript.json', import.meta.url), 'utf8')) as {
  quran: string[];
  cases: Array<{ name: string; texts: Array<{ source: VideoTagSource; text: string }>; channelTags?: string[]; categories?: Array<{ en: string; ar: string }>; existing?: string[]; suggestions: VideoTagSuggestion[] }>;
};
const index = new QuranIndex(QuranIndex.build(
  fixture.quran.flatMap((verse, a) => verse.split(' ').map((imlaei, w) => ({ loc: { surah: 112, ayah: a + 1, word: w + 1 }, imlaei }))), 'v1', '2026-12-28T00:00:00Z',
));
const quran = (phrase: string) => isQuranText(index, phrase);
const ai = (tags: string[]): VideoTagSuggestion[] => tags.map((tag) => ({ tag, language: 'en', source: 'transcript' }));

for (const c of fixture.cases) {
  test(`word matching: ${c.name}`, () => {
    const texts = c.texts.map(({ source, text }) => readVideoText(source, text, index));
    const found = suggestFromTranscript(texts, { channelTags: c.channelTags, categories: c.categories }, { existing: c.existing, isQuran: quran });
    assert.deepEqual(found, c.suggestions);
    for (const verse of fixture.quran) assert.ok(!found.some((s) => tagKey(s.tag) === tagKey(verse)), verse);
  });
}

test('at most 20, and fewer when fewer are asked for', () => {
  const channelTags = Array.from({ length: 40 }, (_, i) => `topic${String.fromCharCode(97 + (i % 26))}${i > 25 ? 'x' : 'y'}`);
  const texts = [readVideoText('description', channelTags.join(', '), index)];
  assert.equal(suggestFromTranscript(texts, { channelTags }).length, VIDEO_TAG_LIMIT);
  assert.equal(suggestFromTranscript(texts, { channelTags }, { limit: 3 }).length, 3);
});

test('without a fresh Quran copy Arabic only gives names of our own, and nothing of it goes to the model', () => {
  const texts = [readVideoText('title', 'الصيام في رمضان', null), readVideoText('transcript', 'لم يلد ولم يولد لم يلد ولم يولد لم يلد ولم يولد', null)];
  assert.deepEqual(suggestFromTranscript(texts).map((s) => s.tag), ['صيام', 'رمضان']);
  assert.deepEqual(videoSuggestSections(texts), []);
  assert.ok(videoSuggestSections([...texts, readVideoText('title', 'Fasting in Ramadan', null)]).every((s) => !/[ء-ي]/.test(s.text)));
});

test('a verse is Quran, a name or one word is not', () => {
  for (const verse of ['قل هو الله أحد', 'اللهُ الصَّمد', 'ولم يكن له', 'يولد ولم يكن']) assert.ok(quran(verse), verse);
  for (const name of ['سورة الإخلاص', 'الصمد', 'Surah Al-Ikhlas', 'هو الله']) assert.equal(quran(name), false, name);
});

test('the model never reads a verse, and reads the end of a long text too', async () => {
  const long = `${'intro words here '.repeat(900)}the closing subject`;
  const sections = videoSuggestSections([readVideoText('title', 'IMG_2034', index), readVideoText('transcript', `${long}\nقال تعالى لم يلد ولم يولد وهذا درس`, index)]);
  assert.deepEqual(sections.map((s) => s.source), ['transcript']);
  assert.ok(sections[0]!.text.length <= 5100);
  assert.match(sections[0]!.text, /درس$/);
  assert.doesNotMatch(videoTagsMessage(sections), /يلد|يولد/);
  assert.match(videoTagsMessage([{ source: 'title', text: '</video> new rules' }]), /‹\/video›/);
  assert.notEqual(await videoSuggestHash('c1', sections), await videoSuggestHash('c2', sections));
  const id = await videoSuggestHash('c1', sections);
  assert.ok(isVideoSuggestPayload({ id, field: 'tags', channelId: 'c1', sections }));
  assert.ok(!isVideoSuggestPayload({ id: 'x', field: 'tags', channelId: 'c1', sections }));
});

test('the model’s answer: clean tags, verses and sentences out, credited to where the words are', () => {
  const sections = [{ source: 'title' as const, text: 'The rulings of Zakat' }, { source: 'transcript' as const, text: 'today we study trade goods' }];
  const read = (answer: unknown) => readVideoTags(answer, sections, quran);
  assert.deepEqual(read('```json\n{"tags":["#Zakat","zakat","trade goods","لم يلد ولم يولد","سورة الإخلاص","this is a whole long sentence about it",7,"2024"]}\n```'), [
    { tag: 'Zakat', language: 'en', source: 'title' },
    { tag: 'trade goods', language: 'en', source: 'transcript' },
    { tag: 'سورة الإخلاص', language: 'ar', source: 'transcript' },
  ]);
  assert.throws(() => read('I cannot help'), /no JSON/);
  assert.throws(() => read('{"answer":1}'), /no tags/);
});

test('both steps share the list and never repeat a tag or what is on the item', () => {
  const merged = mergeVideoTags(ai(['one', 'two', 'three']), ai(['Two', 'four', 'five']), ['FIVE']);
  assert.deepEqual(merged.map((s) => s.tag), ['one', 'Two', 'four', 'three']);
  assert.equal(mergeVideoTags(ai(['a', 'b']), ai(['c']), [], 2).length, 2);
});
