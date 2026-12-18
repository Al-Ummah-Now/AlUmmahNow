import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DuplicateVideo } from '@al-ummah/shared-types';
import { compareDuplicateKeepers, matchDuplicateEvidence, normalizeDuplicateTitle } from '../src/lib/duplicates/evidence';

test('trusted content and provider identifiers outrank fuzzy evidence', () => {
  const left = { titles: ['First title'], contentHash: 'full', importSource: 'youtube:abc', fingerprint: 'partial' };
  const right = { ...left, titles: ['Retitled'] };
  assert.deepEqual(matchDuplicateEvidence(left, right), {
    confidence: 'exact', signals: ['content_hash', 'import_source', 'upload_fingerprint'],
  });
  assert.equal(matchDuplicateEvidence({ titles: [], fingerprint: 'partial' }, left)?.confidence, 'likely');
  assert.equal(matchDuplicateEvidence({ titles: [], importSource: 'other:abc' }, left), null);
});

test('localized title matching requires duration and handles Arabic diacritics', () => {
  const left = { titles: ['An opening', 'مُقَدِّمَـةٌ جَديدَة'], durationSeconds: 60 };
  const right = { titles: ['مقدمة جديدة'], durationSeconds: 61 };
  assert.equal(normalizeDuplicateTitle(left.titles[1]), 'مقدمة جديدة');
  assert.equal(matchDuplicateEvidence(left, right)?.confidence, 'likely');
  assert.equal(matchDuplicateEvidence(left, { ...right, durationSeconds: 61.01 }), null);
  assert.equal(matchDuplicateEvidence(left, { titles: right.titles }), null);
  assert.equal(matchDuplicateEvidence(
    { titles: ['Introduction to language and literature'], durationSeconds: 60 },
    { titles: ['Introductions to language and literature'], durationSeconds: 60 },
  )?.confidence, 'likely');
});

test('perceptual matching uses corresponding frames and bounds the Hamming distance', () => {
  const left = { titles: [], durationSeconds: 40, keyframeHashes: ['0000000000000000', '1111111111111111', null] };
  const right = { ...left, keyframeHashes: ['000000000000003f', '1111111111111111', null] };
  assert.deepEqual(matchDuplicateEvidence(left, right), { confidence: 'possible', signals: ['keyframe_duration'] });
  assert.equal(matchDuplicateEvidence(left, { ...right, keyframeHashes: ['000000000000007f', '1111111111111111', null] }), null);
  assert.equal(matchDuplicateEvidence(left, { ...right, keyframeHashes: [null, ...right.keyframeHashes] }), null);
});

test('a rendition match requires an equal representation, digest and duration', () => {
  const left = { titles: [], durationSeconds: 3, rendition: { representation: '540p-v1', digest: 'abc' } };
  assert.equal(matchDuplicateEvidence(left, left)?.confidence, 'possible');
  assert.equal(matchDuplicateEvidence(left, { ...left, rendition: { representation: '720p-v1', digest: 'abc' } }), null);
  assert.equal(matchDuplicateEvidence(left, { ...left, durationSeconds: 5 }), null);
});

const base: DuplicateVideo = {
  id: 'a', channelId: 'channel', channelName: 'Channel', channelNameEn: null, channelNameAr: null,
  title: 'Test video', titleEn: null, titleAr: null, thumbnailUrl: null,
  durationSeconds: null, sizeBytes: null, views: 2, uploadedAt: '2026-01-01T00:00:00Z',
  publishedAt: '2026-01-02T00:00:00Z', visibility: 'public', captionLanguages: [], playlists: [],
  format: 'video', scheduledPublishAt: null, hasChapters: false, isDraft: false, canRemove: true,
};

test('keeper priority is deterministic across visibility, age, views and captions', () => {
  assert.ok(compareDuplicateKeepers(base, { ...base, visibility: 'private', views: 100 }) < 0);
  assert.ok(compareDuplicateKeepers(base, { ...base, publishedAt: '2026-01-03T00:00:00Z', views: 100 }) < 0);
  assert.ok(compareDuplicateKeepers(base, { ...base, views: 100 }) > 0);
  assert.ok(compareDuplicateKeepers(base, { ...base, captionLanguages: ['ar'] }) > 0);
  assert.ok(compareDuplicateKeepers(base, { ...base, id: 'z' }) < 0);
});
