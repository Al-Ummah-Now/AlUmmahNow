import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { stubModule } from './support/next-navigation-stub';
import { createTranslator } from '../src/i18n/translate';

(globalThis as unknown as { React: unknown }).React = React;
const t = createTranslator('en');
let fail: boolean;
let reads: number;
stubModule('@/i18n/server', { getI18n: async () => ({ t, locale: 'en' }) });
stubModule('@/lib/api/request', {
  fetchAdmin: async () => {
    reads++;
    if (fail) throw new Error('Guide API unavailable');
    return null;
  },
});

async function visit(...slug: string[]) {
  const { default: Page } = await import('../src/app/(protected)/help/[...slug]/page');
  return Page({ params: Promise.resolve({ slug }) });
}

describe('the help article route', () => {
  beforeEach(() => {
    reads = 0;
    fail = false;
  });
  const notFound = { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' };

  it('returns 404 for /help/typo after confirming there is no synced copy', async () => {
    await assert.rejects(visit('typo'), notFound);
    assert.equal(reads, 1);
  });

  it('keeps built-in areas available with or without an API error', async () => {
    const { BuiltInHelpArea } = await import('../src/components/help/BuiltInHelp');
    for (const state of ['none', 'error']) {
      fail = state === 'error';
      const page = await visit('platform-settings');
      assert.equal(page.type, BuiltInHelpArea);
      assert.equal(page.props.state, state);
    }
  });

  it('rejects malformed slugs before reading the guide', async () => {
    await assert.rejects(visit('bad slug'), notFound);
    assert.equal(reads, 0);
  });

  it('renders a retry button and guide link when a valid slug cannot be loaded', async () => {
    fail = true;
    const html = renderToStaticMarkup(await visit('costs', 'overview') as never);
    assert.equal(reads, 1);
    assert.ok(html.includes(t('adminHelp.panel.failed')));
    assert.match(html, /<button[^>]*>Retry<\/button>/);
    assert.match(html, /href="\/help"/);
  });
});
