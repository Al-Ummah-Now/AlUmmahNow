/** Release notes: a highlight that only repeats the summary is not listed again under it. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { visibleHighlights, type ReleaseCopy } from '../src/lib/release-notes/model';

const copy = (summary: string, ...items: string[]): ReleaseCopy => ({
  summary: { en: summary, ar: summary },
  highlights: items.map((text) => ({ en: text, ar: text, kind: 'improved' as const })),
});

describe('visibleHighlights', () => {
  it('drops a highlight that repeats the summary, ignoring end punctuation and spacing', () => {
    assert.deepEqual(visibleHighlights(copy('يشغّل محرر الاستوديو المقاطع.', 'يشغّل محرر  الاستوديو المقاطع'), 'ar'), []);
    assert.deepEqual(visibleHighlights(copy('Search finds releases.', 'Search finds releases'), 'en'), []);
  });
  it('keeps distinct highlights in order and drops repeats among them', () => {
    const out = visibleHighlights(copy('Finding releases is easier.', 'Search finds summaries.', 'Search finds summaries.', 'Deep links work.'), 'en');
    assert.deepEqual(out.map((item) => item.en), ['Search finds summaries.', 'Deep links work.']);
  });
  it('checks each language on its own', () => {
    const release: ReleaseCopy = { summary: { en: 'A.', ar: 'أ.' }, highlights: [{ en: 'A', ar: 'ب', kind: 'new' }] };
    assert.equal(visibleHighlights(release, 'en').length, 0);
    assert.equal(visibleHighlights(release, 'ar').length, 1);
  });
});
