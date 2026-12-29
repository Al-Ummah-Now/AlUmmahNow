/** Media pipeline › Uploads: what each value says, in both languages (app/(protected)/media/uploads/view.ts). */
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as React from 'react';
import Module from 'node:module';
import { AR_TRANSLATIONS, EN_TRANSLATIONS, type AdminUploadRow } from '@al-ummah/shared-types';
import './support/next-navigation-stub';
import { appText, arrivedPercent, opensAtOnce, REASON_TEXT, sendText, shownSpeed, speedText } from '../src/app/(protected)/media/uploads/view';
import { createTranslator } from '../src/i18n/translate';
import { renderStatic } from './support/render';

(globalThis as unknown as { React: unknown }).React = React;
const en = createTranslator('en');
const ar = createTranslator('ar');

const row = (over: Partial<AdminUploadRow> = {}): AdminUploadRow => ({
  videoId: 'v1', uploadId: '7c1e0000-0000-4000-8000-00000000a94f', title: 'Friday khutbah', titleLocalized: { ar: 'خطبة الجمعة' }, channelId: 'c', channelName: 'Noor Channel', channelNameLocalized: { ar: 'قناة نور' },
  state: 'waiting', reason: null, said: null, stored: 176 * 1024 * 1024, fileSize: 420 * 1024 * 1024, speed: 15 * 1024, averageSpeed: 22 * 1024, breaks: 14, lastBreakAt: '2026-12-28T08:40:00.000Z', storageFailed: false,
  startedAt: '2026-12-26T16:40:00.000Z', lastByteAt: '2026-12-28T09:00:00.000Z', app: 'aun-studio/ios', appVersion: '2.9.0', finishBy: null, bunnySend: null, ...over,
});
const job = (status: 'queued' | 'running' | 'retrying' | 'failed') => ({ id: 'bunny-copy-k', kind: 'media.send-to-bunny' as const, status, attempts: 2, maxAttempts: 6, nextRunAt: null, lastError: status === 'failed' ? 'Bunny answered 500' : null });
let UploadsTable: typeof import('../src/app/(protected)/media/uploads/UploadsTable').UploadsTable;
const html = (r: AdminUploadRow, locale: 'en' | 'ar' = 'en', permissions: string[] = ['videos:manage']) => renderStatic(React.createElement(UploadsTable, { items: [r], permissions: permissions as never }), locale);

describe('uploads view', () => {
  it('never says 100% while bytes are missing', () => {
    assert.equal(arrivedPercent({ stored: 999, fileSize: 1000 }, 'en'), '99%');
    assert.equal(arrivedPercent({ stored: 1000, fileSize: 1000 }, 'en'), '100%');
    assert.equal(arrivedPercent({ stored: 0, fileSize: 0 }, 'en'), '0%');
    assert.match(arrivedPercent({ stored: 420, fileSize: 1000 }, 'ar'), /٤٢/);
  });

  it('names the apps as people do, and the website with its browser in the full text', () => {
    assert.deepEqual(appText(en, row()), { name: 'Studio for iPhone', version: '2.9.0', full: 'Studio for iPhone' });
    assert.equal(appText(ar, row({ app: 'aun-studio/windows' })).name, 'الاستوديو على Windows');
    assert.equal(appText(en, row({ app: 'aun-studio' })).name, 'Studio');
    assert.deepEqual(appText(en, row({ app: 'Chrome', appVersion: '140' })), { name: 'Website', version: null, full: 'Website, Chrome 140' });
    assert.deepEqual(appText(en, row({ app: 'okhttp', appVersion: '4.12.0' })), { name: 'okhttp', version: '4.12.0', full: 'okhttp' });
    assert.equal(appText(ar, row({ app: null })).name, 'غير معروف');
    // What each client of ours sends today (AunClient in the native apps, the import tool's User-Agent)
    for (const [app, english, arabic] of [
      ['aun-studio/ios', 'Studio for iPhone', 'الاستوديو على iPhone'],
      ['aun-studio/ipados', 'Studio for iPad', 'الاستوديو على iPad'],
      ['aun-studio/macos', 'Studio for Mac', 'الاستوديو على Mac'],
      ['aun-studio/android', 'Studio for Android', 'الاستوديو على Android'],
      ['aun-studio/windows', 'Studio for Windows', 'الاستوديو على Windows'],
      ['aun-studio/linux', 'Studio for Linux', 'الاستوديو على Linux'],
      ['aun-studio/unknown', 'Studio', 'الاستوديو'],
      ['aun-admin/windows', 'Admin for Windows', 'الإدارة على Windows'],
      ['aun-viewer/android', 'Viewer for Android', 'المشاهدة على Android'],
      ['aun-apple/ios', 'Viewer for iPhone', 'المشاهدة على iPhone'],
      ['aun-desktop/linux', 'Viewer for Linux', 'المشاهدة على Linux'],
      ['aun-core/macos', 'App for Mac', 'التطبيق على Mac'],
      ['AlUmmahNowTools', 'Tools', 'الأدوات'],
    ] as const) assert.deepEqual([appText(en, row({ app })).name, appText(ar, row({ app })).name], [english, arabic], app);
    for (const app of ['Edge', 'Samsung Internet', 'Opera', 'Firefox', 'Chrome', 'Safari', 'Headless Chrome']) assert.equal(appText(ar, row({ app })).name, 'الموقع', app);
  });

  it('a speed only while bytes come, or of a complete upload', () => {
    assert.deepEqual((['uploading', 'waiting', 'stopped', 'uploaded'] as const).map((state) => shownSpeed(row({ state }))), [15360, null, null, 15360]);
    assert.equal(speedText(en, 'en', 15 * 1024), '15 kB/s');
    assert.equal(speedText(en, 'en', null), null);
  });

  it('the reasons are the sentences the creator reads', () => {
    for (const [t, texts] of [[en, EN_TRANSLATIONS], [ar, AR_TRANSLATIONS]] as const) {
      for (const [code, text] of Object.entries(texts.upload.issue)) assert.equal(t(REASON_TEXT[code as keyof typeof REASON_TEXT]), text, code);
    }
  });

  it('opens what needs an eye, and says where the send to Bunny is', () => {
    const send = (status: Parameters<typeof job>[0] | null) => ({ sent: 300, fileSize: 1000, job: status && job(status) });
    assert.deepEqual([opensAtOnce(row()), opensAtOnce(row({ state: 'stopped' })), opensAtOnce(row({ bunnySend: send('failed') })), opensAtOnce(row({ bunnySend: send('running') }))], [false, true, true, false]);
    assert.match(sendText(en, 'en', send('running')), /30% sent/);
    assert.match(sendText(en, 'en', send(null)), /once the upload is complete/);
    assert.match(sendText(ar, 'ar', send('failed')), /تعذّر/);
  });
});

describe('uploads table', () => {
  before(async () => {
    // The server actions the table starts pull in the sign-in client, which this process cannot load
    const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
    const load = loader._load;
    loader._load = (request, ...rest) => (/lib\/api\/(admin|content)$/.test(request) ? {} : load(request, ...rest));
    ({ UploadsTable } = await import('../src/app/(protected)/media/uploads/UploadsTable'));
    loader._load = load;
  });

  it('says nothing about removal unless the server names a day', () => {
    const stopped = { state: 'stopped', reason: 'needs_reupload' } as const;
    assert.doesNotMatch(html(row(stopped)), /Removed after|upload-removed/);
    assert.match(html(row({ ...stopped, finishBy: '2027-01-10' })), /Jan(uary)? 10, 2027, if nothing more arrives/);
  });

  it('a stopped upload asks for the same file while part of it is here, and for the whole file only when nothing is', () => {
    const says = (reason: 'upload_stopped' | 'needs_reupload', locale: 'en' | 'ar') => html(row({ state: 'stopped', reason }), locale);
    assert.match(says('upload_stopped', 'en'), /The file did not arrive complete\. Choose the same video file to continue\./);
    assert.match(says('upload_stopped', 'ar'), /لم يصل الملف كاملًا\. اختر ملف المرئي نفسه للمتابعة\./);
    assert.doesNotMatch(says('upload_stopped', 'en'), /Upload it again/);
    assert.match(says('needs_reupload', 'en'), /The file did not arrive complete\. Upload it again\./);
    assert.match(says('needs_reupload', 'ar'), /لم يصل الملف كاملًا\. ارفعه مرة أخرى\./);
  });

  it('names our storage only when it was the cause of the last interruption', () => {
    const at = { state: 'stopped', reason: 'needs_reupload' } as const;
    assert.match(html(row(at)), /upload-break/);
    assert.doesNotMatch(html(row(at)), /Our storage/);
    assert.match(html(row({ ...at, storageFailed: true })), /Our storage did not take the data/);
    assert.doesNotMatch(html(row({ ...at, breaks: 0, lastBreakAt: null })), /upload-break/);
  });

  it('a deleted video is no link; a failed send shows its error, and Retry only to those who may', () => {
    assert.match(html(row()), /href="\/videos\/v1"/);
    assert.doesNotMatch(html(row({ state: 'stopped', reason: 'deleted' })), /href="\/videos\//);
    const failed = row({ state: 'uploaded', bunnySend: { sent: 0, fileSize: 1000, job: job('failed') } });
    assert.match(html(failed), /Bunny answered 500/);
    assert.match(html(failed), /job-retry-bunny-copy-k/);
    assert.doesNotMatch(html(failed, 'en', []), /job-retry-/);
  });

  it('in Arabic: the Arabic title and channel, Arabic digits, the version as it is written', () => {
    const page = html(row({ state: 'stopped', reason: 'too_long' }), 'ar');
    for (const text of ['خطبة الجمعة', 'قناة نور', '١٤', 'سبب التوقف', '2.9.0']) assert.ok(page.includes(text), text);
    assert.doesNotMatch(page, /Friday|Noor/);
  });
});
