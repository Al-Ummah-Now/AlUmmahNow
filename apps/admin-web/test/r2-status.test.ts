/**
 * R2 status in the admin (epic #687): the badge on the videos list and the
 * video page, the failure details, and the Delivery page's live figures,
 * in English and Arabic.
 */
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { dropBubbles, renderStatic } from './support/render';
import { createTranslator } from '../src/i18n/translate';
import type { AdminVideoR2, TranscodeFailure } from '../src/lib/api/content-types';
import type { MediaLive } from '../src/lib/api/types';

// tsx compiles the component's JSX to React.createElement (Next uses the automatic runtime)
(globalThis as { React?: unknown }).React = React;
// CI resolves two copies of @types/react: render through a plain FC cast (as the other admin-web tests do)
const h = (component: unknown, props: object) => React.createElement(component as React.FC<object>, props) as never;
type R2 = typeof import('../src/components/content/r2');
type Live = typeof import('../src/app/(protected)/media/live');
let r2m: R2;
let livem: Live;
before(async () => {
  r2m = await import('../src/components/content/r2');
  livem = await import('../src/app/(protected)/media/live');
});

const en = createTranslator('en');
const ar = createTranslator('ar');
const ARABIC = /[؀-ۿ]/;
const text = (html: string) => dropBubbles(html).replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

const failure: TranscodeFailure = {
  stage: 'encode',
  stageDetail: '360p,480p,720p,1080p',
  error: 'ffmpeg exited 1',
  attempt: 2,
  elapsedMs: 95_000,
  at: '2026-11-11T10:00:00Z',
  source: { file: 'play_1080p.mp4', bytes: 50 * 1024 * 1024 },
  exitCode: 137,
  stopReason: 'oom',
  instanceId: 'inst-1',
  stderrTail: ['frame=100', 'Error while encoding <stream>'],
};
const base: AdminVideoR2 = { status: 'ready', jobId: 'j', rev: 'r', access: 'pub', attempts: 1, queuedAt: '2026-11-11T09:00:00Z', readyAt: '2026-11-11T09:05:00Z' };

describe('R2 badge', () => {
  it('names every state in words, with progress while transcoding', () => {
    const badge = (r2: Parameters<R2['R2Badge']>[0]['r2'], t = en, prefix = true) => text(renderStatic(h(r2m.R2Badge, { r2, t, prefix }), t === ar ? 'ar' : 'en'));
    assert.equal(badge({ status: 'queued' }), 'R2: Queued');
    assert.equal(badge({ status: 'transcoding', progress: 0.42 }), 'R2: Transcoding 42%');
    assert.equal(badge({ status: 'transcoding' }), 'R2: Transcoding');
    assert.equal(badge({ status: 'ready' }), 'R2: Ready');
    assert.equal(badge({ status: 'failed', error: 'x' }), 'R2: Failed');
    assert.equal(badge(null), 'R2: Not transcoded');
    assert.equal(badge({ status: 'ready' }, en, false), 'Ready', 'no prefix under the list column');
    assert.match(badge({ status: 'failed' }, ar), ARABIC);
    assert.match(renderStatic(h(r2m.R2Badge, { r2: { status: 'failed' }, t: en })), /data-r2-status="failed"/);
  });
});

describe('R2 status on the video page', () => {
  const render = (r2: AdminVideoR2 | null, t = en, locale = 'en') => renderStatic(h(r2m.R2Status, { r2, t, locale }));

  it('a video never transcoded says Bunny plays it', () => {
    const html = render(null);
    assert.match(html, /data-r2-status="none"/);
    assert.match(text(html), /Bunny plays it/);
  });

  it('transcoding shows an accessible progress bar', () => {
    const html = render({ ...base, status: 'transcoding', progress: 0.5, readyAt: undefined });
    assert.match(html, /role="progressbar"[^>]*aria-valuenow="50"/);
    assert.doesNotMatch(html, /r2-failure-details/);
  });

  it('a failed job shows its error in words, and the raw text and failure details behind Details', () => {
    const html = render({ ...base, status: 'failed', failedAt: '2026-11-11T10:00:00Z', error: 'ffmpeg exited 1', failure });
    assert.match(html, /data-testid="r2-error"/);
    const line = text(html.match(/<p[^>]*data-testid="r2-error"[^>]*>(.*?)<\/p>/)![1]!);
    assert.equal(line, 'Error: The file could not be encoded.');
    assert.match(html, /<details[^>]*data-testid="r2-failure-details"/);
    const t = text(html);
    for (const want of ['Details', 'Encoding (360p,480p,720p,1080p)', 'ffmpeg exited 1', 'Attempt', '1:35', 'play_1080p.mp4, 50 MB', '137', 'oom', 'inst-1']) assert.ok(t.includes(want), `missing ${want}: ${t}`);
    assert.match(html, /<pre dir="ltr"[^>]*>frame=100\nError while encoding &lt;stream&gt;<\/pre>/);
  });

  it('stored reason codes read in the page\'s language; the raw English sits only inside Details', () => {
    const raw = 'stalled: no word from the transcoder for 192 min while queued, after 2 automatic re-queues';
    const cases: [string, string, string][] = [
      [raw, 'Processing made no progress for hours and was stopped.', 'لم تتقدّم المعالجة لساعات، فأُوقِفت.'],
      ['container_stopped: exit 137', 'The container stopped before the job finished.', ''],
      ['no_video_stream: audio only', 'The file has no video in it.', ''],
      ['ffmpeg exited 1', 'The file could not be encoded.', ''],
      ['something nobody planned for', 'Unknown error. See the raw error and the log lines.', ''],
    ];
    for (const [error, enLine, arLine] of cases) {
      for (const [t, locale, want] of [[en, 'en', enLine], [ar, 'ar', arLine]] as const) {
        const html = render({ ...base, status: 'failed', error, failure: null as never }, t, locale);
        const line = text(html.match(/<p[^>]*data-testid="r2-error"[^>]*>(.*?)<\/p>/)![1]!);
        if (want) assert.ok(line.endsWith(want), `${locale} ${error}: ${line}`);
        if (locale === 'ar') assert.match(line, ARABIC);
        assert.ok(!line.includes(error), `${locale}: raw text above Details: ${line}`);
        const details = html.match(/<details[^>]*data-testid="r2-failure-details"[^>]*>([\s\S]*?)<\/details>/);
        assert.ok(details && text(details[1]!).includes(error), `${locale}: raw text missing from Details`);
      }
    }
  });

  it('a provider copy\'s error reads in words, raw text behind Details, en and ar', () => {
    const raw = 'stalled: no word from the transcoder for 192 min while queued, after 2 automatic re-queues';
    for (const [t, want] of [[en, 'Processing made no progress for hours and was stopped.'], [ar, 'لم تتقدّم المعالجة لساعات، فأُوقِفت.']] as const) {
      const html = renderStatic(h(r2m.ProviderCopyError, { provider: 'r2', error: raw, t }));
      const line = text(html.match(/<p[^>]*data-testid="video-providers-error-r2"[^>]*>(.*?)<\/p>/)![1]!);
      assert.equal(line, want);
      assert.ok(text(html.match(/<details[^>]*>([\s\S]*?)<\/details>/)![1]!).includes(raw));
    }
  });

  it('an upload in parts that failed says where it stopped and that its parts were removed, en and ar', () => {
    const multipart = { file: '1080p/stream.mp4', state: 'aborted', bytes: 4_600_000_000, partBytes: 512 * 1024 * 1024, parts: 9, partsDone: 3, failedPart: 4 } as const;
    const withParts: TranscodeFailure = { stage: 'upload', error: 'multipart part 4 HTTP 503', attempt: 2, elapsedMs: 60_000, at: '2026-12-15T10:00:00Z', multipart };
    const row = (t = en, locale = 'en') => {
      const html = render({ ...base, status: 'failed', error: 'multipart part 4 HTTP 503', failure: withParts }, t, locale);
      const m = html.match(/<div data-failure="multipart">([\s\S]*?)<\/div>/);
      assert.ok(m, 'the multipart row');
      return text(m[1]!);
    };
    const enRow = row();
    for (const want of ['Upload in parts', '1080p/stream.mp4', '3 of 9 parts', 'cancelled, no parts left in storage', 'Part 4 failed.']) assert.ok(enRow.includes(want), `missing ${want}: ${enRow}`);
    const arRow = row(ar, 'ar');
    assert.match(arRow, ARABIC);
    assert.ok(arRow.includes('1080p/stream.mp4') && arRow.includes('الرفع على أجزاء'), arRow);
    // No row without a multipart upload
    assert.doesNotMatch(render({ ...base, status: 'failed', error: 'x', failure }), /data-failure="multipart"/);
  });

  it('a retry under way still shows the earlier attempt\'s failure, as the last failure', () => {
    const html = render({ ...base, status: 'queued', readyAt: undefined, failure });
    assert.match(text(html), /Details of the last failure/);
    assert.doesNotMatch(html, /data-testid="r2-error"/);
  });

  it('a ready video hides an old failure', () => {
    assert.doesNotMatch(render({ ...base, failure }), /r2-failure-details/);
  });

  it('translates every stage, en and ar', () => {
    const stages = ['start', 'fetch_source', 'probe', 'encode', 'stills', 'upload', 'container'];
    assert.deepEqual(stages.map((s) => r2m.stageText(s, en)), ['Starting', 'Fetching the source', 'Reading the source', 'Encoding', 'Thumbnails', 'Uploading to R2', 'Container stopped']);
    assert.deepEqual(stages.map((s) => r2m.stageText(s, ar)), ['بدء', 'جلب المصدر', 'قراءة المصدر', 'الترميز', 'الصور المصغرة', 'الرفع إلى R2', 'توقف الحاوية']);
    assert.equal(r2m.stageText('mystery', en), 'mystery');
  });

  it('renders in Arabic', () => {
    const html = render({ ...base, status: 'failed', error: 'e', failure }, ar, 'ar');
    assert.match(text(html), /التفاصيل/);
    assert.match(html, /<pre dir="ltr"/);
  });
});

describe('live transcoder figures', () => {
  const live: MediaLive = { transcoding: 1, queued: 3, rangeMin: 2, rangeMax: 4, ceiling: 10, oldestQueuedAt: '2026-11-11T11:45:00Z', oldestQueuedSeconds: 900, at: '2026-11-11T12:00:00Z' };
  const render = (l: MediaLive | null, extra: { stale?: boolean; t?: typeof en; locale?: string } = {}) =>
    renderStatic(h(livem.LiveFigures, { live: l, t: extra.t ?? en, locale: extra.locale ?? 'en', stale: extra.stale, retryAction: async () => {} }));
  const figure = (html: string, id: string) => text(new RegExp(`data-testid="${id}">([^<]*)<`).exec(html)?.[1] ?? '');

  it('shows "N running • M waiting • range min–max", the range and ceiling, the queue and the oldest wait', () => {
    const html = render(live);
    assert.equal(figure(html, 'delivery-live-summary'), '1 running • 3 waiting • range 2–4');
    assert.equal(figure(html, 'delivery-live-transcoding'), '1');
    assert.equal(figure(html, 'delivery-live-ceiling'), 'Range 2–4 • Cloudflare limit: 10');
    assert.equal(figure(html, 'delivery-live-queued'), '3');
    assert.equal(figure(html, 'delivery-live-oldest'), '15:00');
    assert.match(html, /aria-labelledby="delivery-live-title"/);
    assert.doesNotMatch(html, /delivery-live-stale/);
  });

  it('without a range shows the count alone, and nothing waiting says so', () => {
    const html = render({ ...live, rangeMin: null, rangeMax: null, queued: 0, oldestQueuedAt: null, oldestQueuedSeconds: null });
    assert.equal(figure(html, 'delivery-live-transcoding'), '1');
    assert.equal(figure(html, 'delivery-live-oldest'), 'Nothing waiting');
  });

  it('shows the recent start time: p50/p95, then new-container and reused medians', () => {
    const startTimes = { days: 7, samples: 12, p50Ms: 6200, p95Ms: 14800, cold: { samples: 10, p50Ms: 7100, p95Ms: 14800 }, warm: { samples: 2, p50Ms: 900, p95Ms: 1200 }, coldReadyP50Ms: 1100, dispatchP50Ms: 2400 };
    assert.equal(figure(render({ ...live, startTimes }), 'delivery-live-start'), 'Start time (7 days): p50 6.2 sec, p95 14.8 sec (12 transcodes) • new container p50 7.1 sec • reused p50 0.9 sec');
    assert.equal(figure(render({ ...live, startTimes: { ...startTimes, samples: 0, p50Ms: null, p95Ms: null } }), 'delivery-live-start'), 'Start time: no transcodes timed yet.');
    // An older API without start times: nothing shown
    assert.doesNotMatch(render(live), /delivery-live-start/);
    assert.match(figure(render({ ...live, startTimes }, { t: ar, locale: 'ar' }), 'delivery-live-start'), /^زمن البدء \(آخر ٧ أيام\): الوسيط ٦٫٢/);
  });

  it('says when a refresh failed, and when there are no figures', () => {
    assert.match(render(live, { stale: true }), /delivery-live-stale/);
    // No figures: a section-level error with Retry (the section's own refetch), not a dead end
    const none = render(null);
    assert.match(none, /data-testid="delivery-live-unavailable"/);
    assert.match(none, /<button type="button"[^>]*>Retry<\/button>/);
    assert.match(render(null, { t: ar, locale: 'ar' }), /<button type="button"[^>]*>إعادة المحاولة<\/button>/);
  });

  it('renders in Arabic with Eastern Arabic (Hindi) numerals', () => {
    const html = render(live, { t: ar, locale: 'ar' });
    assert.equal(figure(html, 'delivery-live-transcoding'), '١');
    assert.equal(figure(html, 'delivery-live-summary'), '١ قيد التحويل، ٣ في الانتظار، المدى من ٢ إلى ٤');
    assert.match(text(html), ARABIC);
  });
});
