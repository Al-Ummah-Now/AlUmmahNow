/**
 * "Transcribe videos without captions" on the admin channel page: the last run with each video's
 * state and why it failed, Retry only for what failed once the run has ended, no check while one is
 * at work, and a failed read says so; both languages.
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { renderToStaticMarkup } from 'react-dom/server';
import * as React from 'react';
import { BULK_TRANSCRIBE_STATES, type BulkTranscribeRun } from '@al-ummah/shared-types';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { TranscribeMissingPanel } from '../src/app/(protected)/channels/[id]/TranscribeMissingPanel';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

(globalThis as unknown as { React: unknown }).React = React;

const counts = { ...(Object.fromEntries(BULK_TRANSCRIBE_STATES.map((s) => [s, 0])) as BulkTranscribeRun['counts']), failed: 1, no_minutes: 1, ready: 23 };
const run = (over: Partial<BulkTranscribeRun> = {}): BulkTranscribeRun => ({
  id: 'r1', status: 'succeeded', createdAt: '2026-12-20T10:00:00.000Z', language: 'auto', checking: false, total: 25, counts, active: false, retryable: 1, nextOffset: 20,
  items: [
    { videoId: 'v_a', title: 'First', titleLocalized: { ar: 'الأول' }, state: 'failed', language: null, error: 'audio_unavailable' },
    { videoId: 'v_b', title: 'Second', titleLocalized: { ar: 'الثاني' }, state: 'ready', language: 'ar', error: null },
  ],
  ...over,
});
const never = async () => ({ ok: false as const, status: 500, error: 'not called' });

function render(value: BulkTranscribeRun | null | undefined, locale: 'en' | 'ar' = 'en') {
  const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
  return renderToStaticMarkup(React.createElement(Provider, { locale, theme: 'light' }, React.createElement(TranscribeMissingPanel, { channelId: 'ch_1', run: value, api: { preview: never, read: never, start: never, retry: never } })) as never);
}
const text = (html: string) => JSDOM.fragment(html).textContent ?? '';

describe('the transcription card on the admin channel page', () => {
  for (const [locale, m, title, retry, totals] of [
    ['en', en, 'First', 'Retry 1 failed video', 'Failed 1·Skipped 1 (not enough minutes)·Drafts ready 23'],
    ['ar', ar, 'الأول', 'إعادة محاولة مرئي واحد', 'لم ينجح ١·تُخطّي ١ (الدقائق لا تكفي)·مسودة جاهزة ٢٣'],
  ] as const) {
    it(`shows each video's state, why it failed, the pages and Retry (${locale})`, () => {
      const html = render(run(), locale);
      const shown = text(html);
      for (const part of [title, m.channels.transcribe.states.failed, m.channels.transcribe.states.ready, totals, m.imports.captionErrors.audio_unavailable, retry, m.channels.transcribe.next]) assert.ok(shown.includes(part), part);
      assert.ok(html.includes('href="/videos/v_a"') && html.includes('channel-transcribe-look'));
      if (locale === 'ar') assert.ok(!/[0-9{}]/.test(shown), `Arabic digits: ${shown.match(/.{0,20}[0-9{}].{0,20}/)?.[0]}`);
    });
  }

  it('a run at work has neither Retry nor a new check', () => {
    const html = render(run({ status: 'running', active: true }));
    assert.ok(!html.includes('channel-transcribe-retry') && !html.includes('channel-transcribe-look'));
  });

  it('a run still going through the channel gives no total; one that ended before the end can go on', () => {
    const looking = text(render(run({ status: 'running', active: true, checking: true })));
    assert.ok(looking.includes(en.channels.transcribe.looking) && !looking.includes('finished'));
    const none = { ...counts, failed: 0, no_minutes: 0, ready: 0 };
    const stopped = text(render(run({ status: 'cancelled', checking: true, total: 0, counts: none, retryable: 0, items: [] })));
    assert.ok(stopped.includes(en.channels.transcribe.resume));
  });

  it('no run yet, and a failed read, say so', () => {
    assert.ok(text(render(null)).includes(en.channels.transcribe.none));
    assert.ok(text(render(undefined)).includes(en.channels.transcribe.readFailed));
  });
});
