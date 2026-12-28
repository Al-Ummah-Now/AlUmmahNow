import { applyChangesLocally, buildBulkChanges, CLEAR_CATEGORY, EMPTY_BULK_EDIT } from '../bulk-edit';

describe('bulk edit helpers (Epic 5.3)', () => {
  it('sends the text still in the tag box with the tags', () => {
    expect(buildBulkChanges({ ...EMPTY_BULK_EDIT, addTags: { tags: ['Tafsir'], draft: ' Seerah، رمضان ,tafsir,, ' } })).toEqual({ addTags: ['Tafsir', 'Seerah', 'رمضان'] });
  });

  it('returns null when the form changes nothing', () => {
    expect(buildBulkChanges(EMPTY_BULK_EDIT)).toBeNull();
    expect(buildBulkChanges({ ...EMPTY_BULK_EDIT, addTags: { tags: [], draft: ' , ، ' } })).toBeNull();
  });

  it('maps every field to the API shape', () => {
    expect(buildBulkChanges({ visibility: 'private', category: CLEAR_CATEGORY, addTags: { tags: ['a'], draft: '' }, removeTags: { tags: ['b'], draft: 'c' } })).toEqual({
      isPublic: false,
      visibility: 'private',
      category: null,
      addTags: ['a'],
      removeTags: ['b', 'c'],
    });
    expect(buildBulkChanges({ ...EMPTY_BULK_EDIT, visibility: 'public', category: 'education' })).toEqual({ isPublic: true, visibility: 'public', category: 'education' });
  });

  it('applies changes to the local copy without duplicating tags', () => {
    const video = { id: 'v1', isPublic: false, category: 'education', tags: ['Fiqh', 'old'] };
    expect(applyChangesLocally(video, { isPublic: true, category: null, addTags: ['fiqh', 'new'], removeTags: ['OLD'] })).toEqual({
      id: 'v1',
      isPublic: true,
      category: undefined,
      tags: ['Fiqh', 'new'],
    });
    expect(video.tags).toEqual(['Fiqh', 'old']);
  });
});

describe('unlisted (D-SEO-5)', () => {
  it('sends unlisted as not public plus the visibility', () => {
    expect(buildBulkChanges({ ...EMPTY_BULK_EDIT, visibility: 'unlisted' })).toEqual({ isPublic: false, visibility: 'unlisted' });
  });
  it('applies unlisted locally', () => {
    expect(applyChangesLocally({ id: 'v1', isPublic: true }, { isPublic: false, visibility: 'unlisted' })).toMatchObject({ isPublic: false, isUnlisted: true });
  });
});
