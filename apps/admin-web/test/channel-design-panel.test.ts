/**
 * The channel's Design panel in the videos admin (wiki AUN-CHANNEL-DESIGN §14.4): what is published,
 * its checks, versions, the last job and the last reset, in both languages; Reset only for those who
 * may manage channels and only while something is published; a failed read says so.
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { renderToStaticMarkup } from 'react-dom/server';
import * as React from 'react';
import type { ChannelDesignAdminView, PublishedChannelDesign } from '@al-ummah/shared-types';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { ChannelDesignPanel } from '../src/app/(protected)/channels/[id]/ChannelDesignPanel';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

(globalThis as unknown as { React: unknown }).React = React;

const published = {
  v: 1, themeRef: 'nahas@1.0.0', modes: 'dark', accent: '#1f8a70', font: 'naskh', layout: null, version: 3,
  publishedAt: '2026-12-04T09:30:00.000Z', publishedBy: 'owner', derivedFor: 'nahas@1.0.0', vars: {}, varsMore: {}, tokens: {},
  checks: { dark: [{ fg: '#4fb195', bg: '#1a1210', ratio: 6.42, min: 4.5 }] }, clamped: ['dark'],
} as unknown as PublishedChannelDesign;

const view = (over: Partial<ChannelDesignAdminView> = {}): ChannelDesignAdminView => ({
  entitled: true, published,
  history: [3, 2].map((version) => ({ version, publishedAt: `2026-12-0${version + 1}T09:30:00.000Z`, publishedBy: 'owner' })),
  job: { id: 'job_1', channelId: 'ch_1', status: 'failed', attempts: 3, error: 'boom', version: null, createdAt: '2026-12-05T00:00:00.000Z', updatedAt: '2026-12-05T00:00:00.000Z' },
  reset: null, ...over,
});

const text = (html: string) => JSDOM.fragment(html).textContent ?? '';

function render(v: ChannelDesignAdminView | null, canReset = true, locale: 'en' | 'ar' = 'en') {
  const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
  return renderToStaticMarkup(React.createElement(Provider, { locale, theme: 'light' }, React.createElement(ChannelDesignPanel, { channelId: 'ch_1', view: v, canReset, reset: async () => ({ ok: true as const, data: { reset: null } }) })) as never);
}

describe('the Design panel on the admin channel page', () => {
  for (const [locale, m] of [['en', en], ['ar', ar]] as const) {
    it(`shows the published design, its checks, versions and a failed job (${locale})`, () => {
      const html = text(render(view(), true, locale));
      for (const t of [m.channels.design.title, m.channels.design.mode.dark, m.channels.design.fonts.naskh, m.channels.design.adjusted, m.channels.design.live, m.channels.design.retryInJobs, m.channels.design.reset]) {
        assert.ok(html.includes(t), t);
      }
      assert.ok(html.includes('nahas') && html.includes('#1f8a70'));
      const markup = render(view(), true, locale);
      assert.ok(markup.includes('channel-design-checks-dark') && !markup.includes('channel-design-checks-light'));
      if (locale === 'ar') {
        const rest = html.replace(/#[0-9a-f]{6}/gi, '').replace(/nahas/g, '');
        assert.ok(!/[0-9]/.test(rest), `Arabic digits: ${rest.match(/.{0,20}[0-9].{0,20}/)?.[0]}`);
      }
    });
  }

  it('Reset only for those who may manage channels, and only while something is published', () => {
    assert.ok(!render(view(), false).includes('channel-design-reset'));
    const none = render(view({ published: null, reset: { at: '2026-12-06T10:00:00.000Z', by: 'admin-1', reason: 'Colours imitate an official body', version: 3 } }));
    assert.ok(text(none).includes(en.channels.design.none));
    assert.ok(none.includes('Colours imitate an official body') && none.includes('channel-design-reset-info'));
    assert.ok(!none.includes('data-testid="channel-design-reset"'));
  });

  it('a tier without design says so; a failed read says so', () => {
    assert.ok(text(render(view({ entitled: false }))).includes(en.channels.design.notInTier));
    assert.ok(text(render(null)).includes(en.channels.design.readFailed));
  });
});
