/**
 * Transcode troubleshooting panel (videos admin → Delivery): which actions each job state offers,
 * words for every state, reason and Cloudflare problem in en and ar, the logs filter check, the
 * no-token note and the new admin job kinds.
 */
import { assertNoElement } from './support/elements';
import { stubModule } from './support/next-navigation-stub';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { withI18n } from './support/render';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ADMIN_JOB_KINDS, TRANSCODE_REASONS, TROUBLESHOOT_STATES, TROUBLESHOOT_TOKEN_CHECKS, type TroubleshootJob, type TroubleshootStatus } from '@al-ummah/shared-types';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { API_ERROR_LABEL, REASON_LABEL, SOURCE_VERDICT_LABEL, STATE_LABEL, filterProblem, jobActions, orderJobs, sourceLines, statusNote } from '../src/app/(protected)/media/troubleshoot-view';
import { JOB_KIND_LABEL } from '../src/lib/admin-jobs';
import { JOB_STATUS_LABEL } from '../src/app/(protected)/media/metrics';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- walks the message tree by key
const lookup = (messages: unknown, key: string) => key.split('.').reduce<any>((node, part) => node?.[part], messages);

const status = (over: Partial<TroubleshootStatus> = {}): TroubleshootStatus => ({ at: '2026-11-15T12:00:00Z', token: 'ok', containers: null, queues: null, waiting: null, ...over });
const job = (videoId: string, state: TroubleshootJob['state'] = 'queued'): TroubleshootJob => ({
  videoId, jobId: `job-${videoId}`, title: null, state, attempt: 1, maxAttempts: 8, queuedAt: null, startedAt: null, nextRetryAt: null, lastSeenAt: null, progress: null, reason: null, error: null, source: null, instance: null,
});

describe('job actions', () => {
  it('Retry now on everything not transcoding; Cancel on everything still going', () => {
    assert.deepEqual(jobActions({ state: 'queued' }), { retry: true, cancel: true });
    assert.deepEqual(jobActions({ state: 'start_retry' }), { retry: true, cancel: true });
    assert.deepEqual(jobActions({ state: 'waiting_retry' }), { retry: true, cancel: true });
    assert.deepEqual(jobActions({ state: 'running' }), { retry: false, cancel: true });
    assert.deepEqual(jobActions({ state: 'failed' }), { retry: true, cancel: false });
    assert.deepEqual(jobActions({ state: 'cancelled' }), { retry: true, cancel: false });
  });

  it('puts the focused video first and keeps the rest in order', () => {
    const items = [job('aaaaaaaa'), job('bbbbbbbb'), job('cccccccc')];
    assert.deepEqual(orderJobs(items, 'bbbbbbbb').map((j) => j.videoId), ['bbbbbbbb', 'aaaaaaaa', 'cccccccc']);
    assert.equal(orderJobs(items, null), items);
  });
});

describe('logs filter', () => {
  it('loads all logs when empty, blocks drafts, and submits only a chosen video', async (test) => {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://admin.test/' });
    test.after(() => dom.window.close());
    for (const key of ['window', 'document', 'HTMLElement', 'Node', 'HTMLInputElement', 'getComputedStyle'] as const) {
      Object.defineProperty(globalThis, key, { configurable: true, value: key === 'window' ? dom.window : dom.window[key] });
    }
    Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });
    const queries: (string | undefined)[] = [];
    stubModule('../../src/lib/api/admin', {
      getTranscodeLogs: async ({ q }: { q?: string }) => {
        queries.push(q);
        return { ok: true, data: { lines: [], sources: { worker: 'ok', container: 'ok' } } };
      },
    });
    const video = { kind: 'video', id: 'video-123', label: 'Baghdad', secondary: null, imageUrl: null };
    test.mock.method(globalThis, 'fetch', async () => Response.json({ result: { items: [video] } }));
    const { TranscodeTroubleshooting } = await import('../src/app/(protected)/media/TranscodeTroubleshooting');
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    test.after(() => React.act(async () => root.unmount()));
    await React.act(async () => root.render(withI18n(React.createElement(TranscodeTroubleshooting, {
      initial: { status: status(), jobs: null, token: { set: true, last4: null, updatedAt: null, updatedBy: null, test: null } },
      focusVideo: null, failures: {}, canSetToken: false,
    }))));
    const control = (suffix: string) => document.querySelector<HTMLElement>(`[data-testid="troubleshoot-logs-filter-${suffix}"]`)!;
    const load = document.querySelector<HTMLButtonElement>('[data-testid="troubleshoot-logs-load"]')!;
    const type = (text: string) => React.act(async () => {
      const input = control('input');
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, text);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    const submit = () => React.act(async () => { load.form!.requestSubmit(); });

    assert.equal(load.disabled, false);
    await submit();
    await type('Baghdad');
    assert.equal(load.disabled, true);
    await submit();
    assert.deepEqual(queries, [undefined]);
    await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    await React.act(async () => control('option').click());
    assert.equal(load.disabled, false);
    await submit();
    await React.act(async () => control('change').click());
    await type('Another title');
    assert.equal(load.disabled, true);
    await submit();
    await type('');
    assert.equal(load.disabled, false);
    await submit();
    assert.deepEqual(queries, [undefined, video.id, undefined]);
  });

  it('accepts empty, video ids and job ids only', () => {
    assert.equal(filterProblem(''), false);
    assert.equal(filterProblem('912859ed-e618-4d04-8438-874a74a251dd'), false);
    assert.equal(filterProblem('short'), true);
    assert.equal(filterProblem('$workers.scriptName'), true);
    assert.equal(filterProblem('a b c d e f g h'), true);
  });
});

describe('status note', () => {
  it('says why Cloudflare details are missing', () => {
    assert.equal(statusNote(status({ token: 'missing' })), 'transcodeTroubleshoot.noToken');
    assert.equal(statusNote(status({ token: 'unreadable' })), 'transcodeTroubleshoot.unreadableToken');
    assert.equal(statusNote(status()), 'transcodeTroubleshoot.notHere');
    assert.equal(statusNote(status({ containers: { ok: false, error: 'forbidden' } })), null);
  });
});

describe('what the file is', () => {
  const source = { bytes: 13_654_915, container: 'mp4', zeroStartPercent: 1.2, zeroEndPercent: 0, format: 'mov,mp4', streams: [{ kind: 'audio', codec: 'aac' }, { kind: 'cover', codec: 'mjpeg' }], durationSeconds: 812 } as const;
  const words = (messages: unknown) => ((key: string, params: Record<string, string> = {}) => String(lookup(messages, key)).replace(/\{(\w+)\}/g, (_m, k) => params[k] ?? '')) as never;

  it('says it in plain words, with size, length, streams and empty bytes', () => {
    const out = sourceLines({ ...source, streams: [...source.streams] }, 'no_video_stream', words(en), 'en');
    assert.equal(out.verdict, 'The file has sound only, no picture.');
    assert.deepEqual(out.details.slice(2), ['Sound: \u2068aac\u2069', 'Cover image: \u2068mjpeg\u2069', 'Empty bytes: 1.2% of the first MB, 0% of the last MB']);
  });

  it('a stream kind this build does not know is named as another one', () => {
    const out = sourceLines({ ...source, streams: [{ kind: 'new' as never, codec: 'x' }] }, null, words(en), 'en');
    assert.ok(out.details.includes(`${en.transcodeTroubleshoot.source.kinds.other}: \u2068x\u2069`), out.details.join('|'));
  });

  it('in Arabic with Arabic digits and words', () => {
    const out = sourceLines({ ...source, streams: [], zeroEndPercent: 100 }, 'no_video_stream', words(ar), 'ar');
    assert.equal(out.verdict, ar.transcodeTroubleshoot.source.halfWritten);
    assert.match(out.details.join(' '), /[٠-٩]/);
    assert.doesNotMatch(out.details.join(' '), /[0-9]/);
  });

  it('names empty bytes only when there are some', () => {
    const zeros = (over: object) => sourceLines({ ...source, streams: [], zeroStartPercent: 0, zeroEndPercent: 0, ...over }, null, words(en), 'en').details.some((d) => d.startsWith('Empty bytes'));
    assert.deepEqual([zeros({}), zeros({ zeroStartPercent: 0.4 }), zeros({ zeroEndPercent: 100 })], [false, true, true]);
  });

  it('stands in for "no video in it", never for another reason or a file that has one', () => {
    const isReason = (streams: { kind: 'video' | 'audio'; codec: string }[], reason: TroubleshootJob['reason']) => sourceLines({ ...source, streams }, reason, words(en), 'en').isReason;
    const audio = [{ kind: 'audio' as const, codec: 'aac' }];
    assert.deepEqual([isReason(audio, 'no_video_stream'), isReason([], 'no_video_stream'), isReason([{ kind: 'video', codec: 'h264' }], 'no_video_stream'), isReason(audio, 'encode_failed'), isReason(audio, null)], [true, true, false, false, false]);
  });
});

describe('strings', () => {
  const keys = [
    ...TROUBLESHOOT_STATES.map((s) => STATE_LABEL[s]),
    ...TRANSCODE_REASONS.map((r) => REASON_LABEL[r]),
    ...Object.values(API_ERROR_LABEL),
    ...Object.values(SOURCE_VERDICT_LABEL),
    ...TROUBLESHOOT_TOKEN_CHECKS.map((c) => `transcodeTroubleshoot.checks.${c}`),
    JOB_KIND_LABEL['media.transcode-retry'],
    JOB_KIND_LABEL['media.transcode-cancel'],
    JOB_STATUS_LABEL.cancelled,
  ];

  it('every state, reason, problem and check has words in en and ar', () => {
    for (const key of keys) {
      assert.equal(typeof lookup(en, key), 'string', `en ${key}`);
      assert.equal(typeof lookup(ar, key), 'string', `ar ${key}`);
    }
  });

  it('every admin job kind has a label', () => {
    for (const kind of ADMIN_JOB_KINDS) assert.ok(JOB_KIND_LABEL[kind], kind);
  });

  it('Arabic says «مرئي», never فيديو', () => {
    const arText = JSON.stringify(ar.transcodeTroubleshoot);
    assert.doesNotMatch(arText, /فيديو/);
    assert.match(arText, /مرئي/);
  });

  it('the no-token note says so in plain words and names who can fix it', () => {
    assert.match(en.transcodeTroubleshoot.noToken, /No Cloudflare token is set/);
    assert.match(en.transcodeTroubleshoot.noToken, /super admin/);
  });
});

describe('container states and log levels in words (approved-design check 2026-11-15)', () => {
  it('every container state and log level has en and ar words, the Arabic ones in Arabic', () => {
    for (const group of ['instanceStates', 'logLevels'] as const) {
      const keys = Object.keys(lookup(en, `transcodeTroubleshoot.${group}`));
      assert.deepEqual(Object.keys(lookup(ar, `transcodeTroubleshoot.${group}`)), keys, group);
      for (const k of keys) assert.match(lookup(ar, `transcodeTroubleshoot.${group}.${k}`), /[؀-ۿ]/, `${group}.${k}`);
    }
    for (const state of ['running', 'stopped']) assert.ok(lookup(en, `transcodeTroubleshoot.instanceStates.${state}`), state);
    assert.ok(lookup(en, 'transcodeTroubleshoot.logLevels.warn'));
  });
});

describe('backfill errors localized (#1491)', () => {
  it('classifies raw English backfill errors and provides en + ar copy for every code', async () => {
    const { backfillErrorCode } = await import('@al-ummah/shared-types');
    const { ERROR_LABEL, backfillErrorText } = await import('../src/app/(protected)/media/backfill/labels');
    const { createTranslator } = await import('../src/i18n/translate');
    const tEn = createTranslator('en');
    const tAr = createTranslator('ar');

    assert.equal(backfillErrorCode('Bunny answered HTTP 404 for a range of play_720p.mp4', 'copy'), 'bunny_not_found');
    assert.equal(backfillErrorCode('Bunny answered HTTP 502 for a range of original', 'copy'), 'bunny_http');
    assert.equal(backfillErrorCode('Range 0-100: checksum mismatch (MD5 a, R2 b)', 'copy'), 'checksum_mismatch');
    assert.equal(backfillErrorCode('The video was deleted; its own purge removes it from Bunny', 'remove'), 'video_deleted');
    assert.equal(backfillErrorCode('The video is under a hold (containment or suspension); its Bunny copy is kept', 'remove'), 'video_held');
    assert.equal(backfillErrorCode('Verification failed: duration', 'verify'), 'verification_failed');
    assert.equal(backfillErrorCode('Verification failed', 'verify'), 'verification_failed');

    for (const [code, key] of Object.entries(ERROR_LABEL)) {
      const enText = lookup(en, key);
      const arText = lookup(ar, key);
      assert.equal(typeof enText, 'string', `en ${code}`);
      assert.equal(typeof arText, 'string', `ar ${code}`);
      assert.match(arText, /[؀-ۿ]/, `ar ${code}`);
      assert.doesNotMatch(arText, /فيديو/, `ar ${code} uses مرئي`);
    }

    assert.equal(backfillErrorText(tEn, 'Bunny answered HTTP 404 for play_720p.mp4'), en.mediaBackfill.errors.bunny_not_found);
    assert.equal(backfillErrorText(tAr, 'Bunny answered HTTP 404 for play_720p.mp4'), ar.mediaBackfill.errors.bunny_not_found);
    assert.equal(backfillErrorText(tEn, 'Verification failed', null, 'verify'), en.mediaBackfill.errors.verification_failed);
    assert.equal(backfillErrorText(tAr, 'Verification failed', null, 'verify'), ar.mediaBackfill.errors.verification_failed);
  });

  it('shows logsFilterInvalid only once in the role=alert paragraph (not duplicated in Autocomplete hint)', () => {
    const src = readFileSync(new URL('../src/app/(protected)/media/TranscodeTroubleshooting.tsx', import.meta.url), 'utf8');
    const occurrences = src.match(/transcodeTroubleshoot\.logsFilterInvalid/g) ?? [];
    assert.equal(occurrences.length, 1, 'logsFilterInvalid should render only once (inside role="alert")');
    assert.match(src, /hint=\{t\('transcodeTroubleshoot\.logsFilterHint'\)\}/);
  });
});

describe('waiting Studio exports', () => {
  const wait = (over: object = {}) => ({ videoId: 'aaaaaaaa', exportId: 'export-1', channelId: 'ch-1', channelName: 'A channel', title: 'Lesson one', since: '2026-11-15T12:00:00Z', reason: 'channel' as const, running: 3, ahead: 1, ...over });
  const page = async (exports: unknown, locale: 'en' | 'ar' = 'en') => {
    Object.assign(globalThis, { React });
    const { TranscodeTroubleshooting } = await import('../src/app/(protected)/media/TranscodeTroubleshooting');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const html = renderToStaticMarkup(withI18n(React.createElement(TranscodeTroubleshooting, {
      initial: { status: status(), jobs: { items: [], at: '', transcoder: 'ok', exports } as never, token: { set: true, last4: null, updatedAt: null, updatedBy: null, test: null } },
      focusVideo: null, failures: {}, canSetToken: false,
    }), locale));
    return new JSDOM(html).window.document;
  };

  it('say why each waits, above the logs and the token', async () => {
    const doc = await page([wait(), wait({ exportId: 'export-2', reason: 'slots', ahead: 0, channelId: null, channelName: null })]);
    const reasons = [...doc.querySelectorAll('[data-testid="troubleshoot-export-reason"]')].map((p) => p.textContent);
    assert.deepEqual(reasons, ['Waits: 3 exports of this channel are running', 'Waits: every place for transcodes and exports is taken']);
    const list = doc.querySelector('[data-testid="troubleshoot-exports"]')!;
    assert.match(list.textContent!, /1 export of this channel comes before it/);
    assert.ok(list.querySelector('time[datetime="2026-11-15T12:00:00Z"]'));
    assert.ok(list.querySelector('a[href="/videos/aaaaaaaa"]') && list.querySelector('a[href="/channels/ch-1"]'));
    assert.ok(list.compareDocumentPosition(doc.querySelector('form')!) & 4, 'before the logs form');
    assert.match((await page([wait()], 'ar')).querySelector('[data-testid="troubleshoot-export-reason"]')!.textContent!, /^تنتظر: تجري ٣ عمليات تصدير لهذه القناة$/);
  });

  it('show nothing while none waits, and say so when the transcoder does not answer', async () => {
    for (const none of [[], undefined]) assertNoElement((await page(none)).querySelector('[data-testid^="troubleshoot-export"]'));
    assert.ok((await page(null)).querySelector('[data-testid="troubleshoot-exports-unavailable"]'));
  });
});
