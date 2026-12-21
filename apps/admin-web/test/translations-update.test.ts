/** The Translations page's one Save sends every changed string of the section as one merge update (owner 2026-12-20). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildNestedUpdate } from '../src/lib/translation-update';

describe('buildNestedUpdate', () => {
  it('holds every changed string, siblings under one parent', () => {
    assert.deepEqual(
      buildNestedUpdate('video', [
        { path: ['title'], value: 'Title' },
        { path: ['actions', 'save'], value: 'Save' },
        { path: ['actions', 'share', 'copy'], value: 'Copy link' },
      ]),
      { video: { title: 'Title', actions: { save: 'Save', share: { copy: 'Copy link' } } } },
    );
  });
  it('carries only the changed strings: the server merges', () => {
    assert.deepEqual(buildNestedUpdate('common', [{ path: ['appName'], value: 'Al Ummah Now' }]), { common: { appName: 'Al Ummah Now' } });
  });
});
