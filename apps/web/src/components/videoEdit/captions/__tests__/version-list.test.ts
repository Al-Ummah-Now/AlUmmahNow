import { byLanguage, canTranslateFrom, shortList, versionLook } from '../version-list';
import { version } from './versions-fixture';

const numbers = (list: Array<{ number: number }>) => list.map((v) => v.number);

describe('version-list', () => {
  it('groups by language: what viewers have captions in first, then the newest work', () => {
    const groups = byLanguage([version(9, { language: 'fr' }), version(1, { language: 'en', published: true }), version(5), version(6)]);
    expect(groups.map((g) => g.language)).toEqual(['en', 'fr', 'ar']);
    expect(groups[0]!.published?.number).toBe(1);
    expect(numbers(groups[2]!.versions)).toEqual([6, 5]);
  });

  it('shows the newest three, and always the published one and the runs at work', () => {
    expect(numbers(shortList([version(5), version(4), version(3), version(2), version(1)]))).toEqual([5, 4, 3]);
    expect(numbers(shortList([version(7, { state: 'in_progress' }), version(6), version(5), version(4), version(3), version(1, { published: true })]))).toEqual([7, 6, 5, 4, 1]);
  });

  it('a failed run never takes the place of a good version, and goes once something newer finished', () => {
    const failed = (n: number) => version(n, { state: 'failed', error: 'failed' });
    expect(numbers(shortList([failed(7), failed(6), failed(5), version(3), version(2), version(1)]))).toEqual([7, 3, 2, 1]);
    expect(numbers(shortList([version(7), failed(6), version(3)]))).toEqual([7, 3]);
  });

  it('says how a version stands with viewers', () => {
    expect(versionLook(version(1))).toBe('unpublished');
    expect(versionLook(version(1, { published: true, publishedVersion: 1 }))).toBe('published');
    expect(versionLook(version(1, { published: true, version: 2, publishedVersion: 1 }))).toBe('outdated');
    expect(versionLook(version(1, { state: 'failed' }))).toBe('failed');
  });

  it('translates only from finished text that is not a translation', () => {
    expect([version(1), version(1, { kind: 'upload' }), version(1, { kind: 'translate' }), version(1, { state: 'failed' }), version(1, { cues: 0 })].map(canTranslateFrom)).toEqual([true, true, false, false, false]);
  });
});
