/** Caption versions: their ids, the one track viewers get, and "the current captions" of a language. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  captionDraftKey,
  captionVersionId,
  captionVersionKey,
  currentCaptionKeys,
  isCaptionVersionId,
  publishedSubtitleTrack,
  publishedSubtitleTracks,
  readCurrentCaptions,
  type SubtitleTrack,
} from '@al-ummah/shared-types';

const track = (over: Partial<SubtitleTrack>) =>
  ({ id: 't', language: 'ar', label: 'x', uploadedBy: 'u', uploadedAt: 'x', fileSize: 1, format: 'vtt', url: 'u', ...over }) as unknown as SubtitleTrack;

function bucket(objects: Record<string, unknown>) {
  return {
    async get(key: string) {
      return key in objects ? { text: async () => JSON.stringify(objects[key]) } : null;
    },
    async list({ prefix, delimiter }: { prefix: string; delimiter?: string }) {
      return {
        objects: Object.keys(objects)
          .filter((k) => k.startsWith(prefix) && !(delimiter && k.slice(prefix.length).includes(delimiter)))
          .map((key) => ({ key })),
      };
    },
  };
}

describe('caption version ids', () => {
  it('are cv_ + ULID and sort by time', () => {
    const a = captionVersionId(1_700_000_000_000);
    const b = captionVersionId(1_700_000_000_001);
    assert.ok(isCaptionVersionId(a) && isCaptionVersionId(b));
    assert.ok(a < b);
    assert.notEqual(captionVersionId(1), captionVersionId(1));
    for (const bad of ['cv_', 'cv_../x', a.toLowerCase(), `${a}0`, null]) assert.equal(isCaptionVersionId(bad), false);
  });
});

describe('the track viewers get', () => {
  it("is one per language: the default, else the creator's, else the machine's", () => {
    const creator = track({ id: 'c', origin: 'upload' });
    const machine = track({ id: 'm', origin: 'machine' });
    assert.equal(publishedSubtitleTrack([machine, creator], 'ar')!.id, 'c');
    assert.equal(publishedSubtitleTrack([creator, { ...machine, isDefault: true }], 'AR')!.id, 'm');
    assert.equal(publishedSubtitleTrack([machine], 'ar')!.id, 'm');
    assert.equal(publishedSubtitleTrack([machine], 'en'), undefined);
    assert.deepEqual(publishedSubtitleTracks([machine, creator, track({ id: 'e', language: 'en' })]).map((t) => t.id), ['c', 'e']);
  });
});

describe('the current captions of a video and language', () => {
  const ids = [1, 2, 3].map((n) => captionVersionId(n));
  const files = Object.fromEntries(ids.map((id) => [captionVersionKey('v', 'ar', id), { id }]));
  const meta = (versionId: string) => ({ 'v/metadata.json': { tracks: [track({ versionId })] } });
  const current = async (objects: Record<string, unknown>) => (await readCurrentCaptions(bucket(objects), 'v', 'ar'))?.key;

  it('are the newest version that is not published, else the newest', async () => {
    assert.equal(await current({ ...files, ...meta(ids[1]!) }), captionVersionKey('v', 'ar', ids[2]!));
    assert.equal(await current({ ...files, ...meta(ids[2]!) }), captionVersionKey('v', 'ar', ids[1]!));
    assert.equal(await current({ [captionVersionKey('v', 'ar', ids[0]!)]: {}, ...meta(ids[0]!) }), captionVersionKey('v', 'ar', ids[0]!));
  });

  it('fall back to the draft of a language that has no version yet', async () => {
    const b = bucket({ ...files, [captionDraftKey('v', 'ar')]: {}, [captionDraftKey('v', 'en')]: {}, 'v/drafts/en/v1.json': {} });
    assert.deepEqual(
      [...(await currentCaptionKeys(b, 'v'))].sort(),
      [['ar', captionVersionKey('v', 'ar', ids[2]!)], ['en', captionDraftKey('v', 'en')]],
    );
    assert.equal(await readCurrentCaptions(b, 'v', 'fr'), null);
  });
});
