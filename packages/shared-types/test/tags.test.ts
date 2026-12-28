import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  cleanTagList, joinTagText, MAX_TAG_LENGTH, MAX_TAGS, parseTagText, shortenTag, splitTagDraft, tagKey, tagLanguage,
} from '../src/tags.ts';
import { findGlossaryTerm, ISLAMIC_GLOSSARY } from '../src/search/glossary.ts';

interface ParseCase { name: string; text: string; existing?: string[]; tags: string[]; tooLong?: string[]; overLimit?: string[] }
interface CleanCase { name: string; input: string | string[]; tags: string[] }
const rules = JSON.parse(readFileSync(new URL('./fixtures/tag-rules.json', import.meta.url), 'utf8')) as {
  limits: { tagLength: number; tags: number }; parse: ParseCase[]; clean: CleanCase[];
};

describe('tag rules (shared cases)', () => {
  it('uses the shared limits', () => {
    assert.deepEqual(rules.limits, { tagLength: MAX_TAG_LENGTH, tags: MAX_TAGS });
  });
  for (const c of rules.parse) {
    it(c.name, () => {
      assert.deepEqual(parseTagText(c.text, { existing: c.existing }), { tags: c.tags, tooLong: c.tooLong ?? [], overLimit: c.overLimit ?? [] });
    });
  }
  for (const c of rules.clean) {
    it(c.name, () => {
      assert.deepEqual(cleanTagList(c.input), c.tags);
      // Cleaning again, also through the comma-separated upload field, changes nothing
      assert.deepEqual(cleanTagList(c.tags), c.tags);
      assert.deepEqual(cleanTagList(c.tags.join(',')), c.tags);
    });
  }
});

describe('tag helpers', () => {
  it('splits what is finished from what is being typed', () => {
    assert.deepEqual(splitTagDraft('fiqh'), { finished: '', draft: 'fiqh' });
    assert.deepEqual(splitTagDraft('fiqh,'), { finished: 'fiqh,', draft: '' });
    assert.deepEqual(splitTagDraft('fiqh، sal'), { finished: 'fiqh،', draft: 'sal' });
    assert.deepEqual(splitTagDraft('Friday sermon '), { finished: '', draft: 'Friday sermon ' });
    assert.deepEqual(splitTagDraft('Friday #'), { finished: 'Friday ', draft: '#' });
    assert.deepEqual(splitTagDraft('##'), { finished: '', draft: '##' });
    assert.deepEqual(splitTagDraft('C#'), { finished: '', draft: 'C#' });
  });

  it('keeps text it could not add readable as the same tags', () => {
    const long = 'x'.repeat(51);
    const { tooLong } = parseTagText(`#${long}, ${long}y`);
    assert.deepEqual(parseTagText(joinTagText(tooLong)).tooLong, [long, `${long}y`]);
  });

  it('never cuts a character in half', () => {
    assert.equal(shortenTag(`${'a'.repeat(49)}😀b`), 'a'.repeat(49));
  });

  it('is stable: what it returns is never changed by a second pass', () => {
    for (const text of ['#_#x', '#a_#b', '_#x', '#\u200f#x', 'x #', '# _', '\u200f#a']) {
      const once = cleanTagList(text);
      assert.deepEqual(cleanTagList(once), once, text);
    }
  });

  it('compares and reads languages', () => {
    assert.equal(tagKey(' Friday\u200f  Sermon'), 'friday sermon');
    assert.equal(tagLanguage('صلاة'), 'ar');
    assert.equal(tagLanguage('Prayer'), 'en');
    assert.equal(tagLanguage('2024'), null);
  });
});

describe('glossary', () => {
  it('finds a term by either language and any spelling', () => {
    for (const word of ['Salah', 'prayer', 'صلاة', 'الصَّلاة']) assert.equal(findGlossaryTerm(word)?.ar, 'صلاة', word);
    assert.equal(findGlossaryTerm('Ramadhan')?.en, 'Ramadan');
    assert.equal(findGlossaryTerm('camera'), undefined);
  });

  it('holds valid tags, each form naming one term', () => {
    const seen = new Set<string>();
    for (const term of ISLAMIC_GLOSSARY) {
      assert.deepEqual(cleanTagList([term.ar, term.en]), [term.ar, term.en]);
      assert.equal(tagLanguage(term.ar), 'ar');
      assert.equal(tagLanguage(term.en), 'en');
      for (const form of [term.ar, term.en]) {
        assert.ok(!seen.has(tagKey(form)), form);
        seen.add(tagKey(form));
        assert.equal(findGlossaryTerm(form), term, form);
      }
    }
  });
});
