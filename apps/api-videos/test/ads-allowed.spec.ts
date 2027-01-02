/**
 * Which videos may have an ad beside them (wiki AUN-ADS §2): each place ads never appear, and every fact that is
 * missing means no ad.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AD_CATEGORIES, AD_NEVER_CATEGORIES, DEFAULT_KIDS_CATEGORIES, VIDEO_CATEGORIES, adsAllowed, setKidsCategories, setKidsCategoriesUnread } from '@al-ummah/shared-types';

const video = (over: Record<string, unknown> = {}) => ({ id: 'v1', isPublic: true, uploadStatus: 'ready', category: 'fiqh', ...over });
const CLEAR = { excluded: false, underReview: false };
const allowed = (over: Record<string, unknown> = {}, facts: { excluded: boolean | null; underReview: boolean | null } = CLEAR) => adsAllowed(video(over) as never, facts);

describe('adsAllowed', () => {
  afterEach(() => {
    setKidsCategories(DEFAULT_KIDS_CATEGORIES);
    setKidsCategoriesUnread(false);
  });

  it('a public, categorized video with every fact known may have one', () => {
    assert.equal(allowed(), true);
    for (const category of AD_CATEGORIES) assert.equal(allowed({ category }), true, category);
  });

  it('every built-in category is either allowed or on the never-list', () => {
    assert.deepEqual([...AD_CATEGORIES, ...AD_NEVER_CATEGORIES].sort(), VIDEO_CATEGORIES.map((c) => c.value).sort());
    for (const category of ['quran_recitation', 'quran_tafsir', 'khutbah', 'islamic_kids', 'islamic_news']) assert.equal(allowed({ category }), false, category);
  });

  it('no category, or one we have not looked at, means no ad', () => {
    for (const category of [undefined, null, '', 'another_recitation', 'FIQH', ['fiqh']]) assert.equal(allowed({ category }), false, String(category));
  });

  it('children, age limits, live and Shorts', () => {
    assert.equal(allowed({ madeForKids: true }), false);
    assert.equal(allowed({ importedFrom: { madeForKids: true } }), false);
    assert.equal(allowed({ ageRestricted: true }), false);
    assert.equal(allowed({ isLive: true }), false);
    assert.equal(allowed({ isShort: true }), false);
    setKidsCategories(['fiqh']);
    assert.equal(allowed(), false, 'an admin made the category one for kids');
    setKidsCategories([]);
    setKidsCategoriesUnread(true);
    assert.equal(allowed(), false, 'which categories are for kids is not known');
  });

  it('only what is listed for everyone', () => {
    for (const over of [{ isPublic: false }, { isPublic: false, isUnlisted: true }, { isHidden: true }, { isDeleted: true }, { isDraft: true }, { uploadStatus: 'processing' }, { scheduledPublishStatus: 'scheduled' }, { premiereHold: { streamId: 's' } }, { review: { status: 'held' } }]) {
      assert.equal(allowed(over), false, JSON.stringify(over));
    }
    assert.equal(adsAllowed(null, CLEAR), false);
  });

  it('turned off by an admin, reported, or not known to be neither', () => {
    for (const value of [true, null, undefined]) {
      assert.equal(allowed({}, { excluded: value as never, underReview: false }), false, `excluded ${value}`);
      assert.equal(allowed({}, { excluded: false, underReview: value as never }), false, `underReview ${value}`);
    }
  });
});
