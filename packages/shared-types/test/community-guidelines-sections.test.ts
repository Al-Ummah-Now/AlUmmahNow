import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { COMMUNITY_GUIDELINES_AR, COMMUNITY_GUIDELINES_EN, COMMUNITY_GUIDELINES_SECTIONS, hiddenGuidelinesSections } from '../src/i18n-community-guidelines.ts';

describe('community guidelines sections', () => {
  it('lists every section that has a text, in both languages', () => {
    assert.deepEqual(Object.keys(COMMUNITY_GUIDELINES_EN.sections), [...COMMUNITY_GUIDELINES_SECTIONS]);
    assert.deepEqual(Object.keys(COMMUNITY_GUIDELINES_AR.sections), [...COMMUNITY_GUIDELINES_SECTIONS]);
  });

  it('reads the hidden ones in page order and ignores what it does not know', () => {
    assert.deepEqual(hiddenGuidelinesSections(['reporting', 'gone', 7, 'respect', 'respect']), ['respect', 'reporting']);
    for (const bad of [undefined, null, 'respect', { respect: true }, 3]) assert.deepEqual(hiddenGuidelinesSections(bad), []);
  });
});
