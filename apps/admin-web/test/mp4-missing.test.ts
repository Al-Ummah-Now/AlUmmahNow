/** "Make missing MP4s" panel (Media › Progressive MP4s): super admins only, both languages, when it keeps refreshing. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { createTranslator } from '../src/i18n/translate';
import { SUB_PAGES } from '../src/components/shell/nav-model';
import { mp4MissingActive, mp4MissingErrorsHref } from '../src/app/(protected)/media/mp4-missing-view';

const run = (over: Record<string, unknown> = {}) => ({
  runId: 'mp4m-1', status: 'done' as const, startedAt: 'x', updatedAt: 'x', startedBy: 'a',
  counts: { scanned: 3, queued: 2, alreadyQueued: 0, hasMp4: 1, skipped: 0 }, ...over,
});

describe('Make missing MP4s', () => {
  it('is a Media tab for super admins only', () => {
    const tab = SUB_PAGES['/media'].find((p) => p.id === 'mp4');
    assert.equal(tab?.href, '/media/mp4');
    const access = { media: true, mediaRead: true, processing: true } as never;
    assert.equal(tab?.requires?.(access), false, 'an admin with media:manage does not see it');
    assert.equal(tab?.requires?.({ ...(access as object), superAdmin: true } as never), true);
  });

  it('keeps refreshing while pages run or jobs are out', () => {
    assert.equal(mp4MissingActive(null), false);
    assert.equal(mp4MissingActive(run({ status: 'running' })), true);
    assert.equal(mp4MissingActive(run({ outcomes: { done: 1, failed: 0, pending: 1 } })), true);
    assert.equal(mp4MissingActive(run({ outcomes: { done: 1, failed: 1, pending: 0 } })), false);
    assert.match(mp4MissingErrorsHref(), /^\/errors\?tab=needs-action&q=/);
  });

  it('has every string in both languages, with the same placeholders, and no «فيديو»', () => {
    const holes = (s: string) => [...s.matchAll(/\{[^}]+\}/g)].map((m) => m[0]).sort();
    for (const [key, text] of Object.entries(en.mp4Missing)) {
      const arabic = (ar.mp4Missing as Record<string, string>)[key];
      assert.ok(arabic, key);
      assert.deepEqual(holes(arabic), holes(text), key);
      assert.ok(!arabic.includes('فيديو'), key);
    }
    for (const t of [createTranslator('en'), createTranslator('ar')]) {
      for (const key of ['subPages.media.mp4', 'auditLog.actions.mp4_missing']) assert.notEqual(t(key as never), key);
    }
  });
});
