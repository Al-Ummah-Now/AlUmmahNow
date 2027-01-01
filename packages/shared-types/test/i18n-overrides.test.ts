/**
 * A stored translation whose kind is not the built-in text's (text where a list belongs, a list where text belongs)
 * never reaches a page: the built-in value is used. And what a save may hold.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as o from '../src/i18n-overrides.ts';

const section = (id: string) => ({ id, heading: `Heading ${id}`, blocks: [{ type: 'p', text: 'Text' }, { type: 'steps', items: ['One', 'Two'] }] });
const defaults = {
  page: { title: 'Title', points: ['One', 'Two'], none: [] as string[] },
  help: { sections: [section('a'), section('b')] },
};
const apply = (path: string, value: unknown) => {
  const stored: any = {};
  path.split('.').reduce((node, key, i, all) => (node[key] = i === all.length - 1 ? value : {}), stored);
  return o.applyTranslationOverrides(defaults, stored, [path]);
};

describe('applyTranslationOverrides: a stored value of another kind', () => {
  it('keeps the built-in value', () => {
    for (const [path, value] of [
      ['page.points', 'One,Two'],
      ['page.points', ['One', 2]],
      ['page.points', ['One', null]],
      ['page.points', { 0: 'One' }],
      ['page.points.0', 'One'],
      ['page.none', ''],
      ['page.title', ['Title']],
      ['page.title', 5],
      ['page.title', null],
      ['page.title.deep', 'x'],
      ['page', 'x'],
      ['help.sections', '[object Object],[object Object]'],
      ['help.sections', ['a']],
      ['help.sections', [{ id: 'a', heading: 'No blocks' }]],
      ['help.sections', [{ ...section('a'), blocks: [{ type: 'steps', text: 'No items' }] }]],
    ] as const) assert.deepEqual(apply(path, value), defaults, `${path} = ${JSON.stringify(value)}`);
  });

  it('takes a value of the same kind, whatever its length', () => {
    assert.deepEqual(apply('page.points', ['A', 'B', 'C']).page.points, ['A', 'B', 'C']);
    assert.deepEqual(apply('page.points', []).page.points, []);
    assert.deepEqual(apply('page.none', ['New']).page.none, ['New']);
    assert.equal(apply('page.title', '').page.title, '');
    assert.equal(apply('help.sections', [section('z')]).help.sections[0]!.heading, 'Heading z');
  });
});

describe('usableOverrides', () => {
  it('drops the keys whose stored value cannot be used', () => {
    const stored = { page: { title: 'Mine', points: 'One,Two' } };
    assert.deepEqual(o.usableOverrides(defaults, stored, ['page.points', 'page.title', 'page.none']), ['page.title', 'page.none']);
  });
});

describe('withBuiltInKinds (a file without an override list)', () => {
  it('replaces only the values of another kind, and keeps keys the repo does not have', () => {
    const stored = { page: { title: 'Mine', points: 'One,Two', extra: 'x' }, help: 'text', other: { a: 'b' } };
    assert.deepEqual(o.withBuiltInKinds(defaults, stored), {
      page: { title: 'Mine', points: ['One', 'Two'], extra: 'x' },
      help: defaults.help,
      other: { a: 'b' },
    });
    assert.equal(stored.page.points, 'One,Two', 'the stored file is not changed');
  });
});

describe('translationKindProblems', () => {
  it('accepts text for text, lists for lists and new keys', () => {
    assert.deepEqual(o.translationKindProblems(defaults, { page: { title: 'x', points: ['a'] }, help: { sections: [section('q')] }, brandNew: { a: 'b', c: ['d'] } }), []);
  });
  it('names each value of another kind', () => {
    assert.deepEqual(
      o.translationKindProblems(defaults, { page: { title: ['x'], points: 'a,b', none: [1] }, help: 'x', brandNew: { a: 3 } }),
      [
        'page.title must be text',
        'page.points must be a list with entries like the built-in ones',
        'page.none must be a list with entries like the built-in ones',
        'help must be a group of texts',
        'brandNew.a must be text or a list of texts',
      ],
    );
    assert.deepEqual(o.translationKindProblems(defaults, { page: { title: {} } }), ['page.title must be text']);
  });
});
