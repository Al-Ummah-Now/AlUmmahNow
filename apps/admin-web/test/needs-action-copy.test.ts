/** Needs action words in the reader's language (#2198): titles, reasons and Retry results. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { allowanceAlertMessage, allowanceAlertTitle, CF_METER_NAMES, formatPercent, type AllowanceAlertFacts } from '@al-ummah/shared-types';
import { createTranslator } from '../src/i18n/translate';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { needsActionReason, needsActionTitle, retryResultClass, retryResultText } from '../src/app/(protected)/errors/needs-action-copy';

const t = { en: createTranslator('en'), ar: createTranslator('ar') };
const hasLatin = (s: string) => /[A-Za-z]{3,}/.test(s.replace(/\b(CSAM|NCMEC|CyberTipline|Cloudflare|Bunny|Stream|Quran|Foundation|YouTube|Takeout|Resend|D1|R2|X)\b/g, ''));

describe('Needs action titles', () => {
  it('every known title reads in Arabic, with «مرئي» and never «فيديو», and in English as stored', () => {
    for (const [slug, text] of Object.entries(en.needsActionCopy.titles)) {
      const stored = text.replace(/’/g, "'");
      assert.equal(needsActionTitle(t.en, 'en', stored), text, slug);
      const arabic = needsActionTitle(t.ar, 'ar', stored);
      assert.equal(arabic, ar.needsActionCopy.titles[slug as keyof typeof ar.needsActionCopy.titles], slug);
      assert.ok(!hasLatin(arabic), `${slug}: ${arabic}`);
      assert.ok(!/فيديو/.test(arabic), slug);
    }
    assert.equal(needsActionTitle(t.ar, 'ar', 'R2 transcode failed (Bunny unaffected)'), 'فشل التحويل على R2، ولم يتأثر Bunny');
  });

  it('templated titles read through their pattern; code names are left for Details', () => {
    assert.equal(needsActionTitle(t.ar, 'ar', 'Queue message dead-lettered (CaptionJob)'), 'لم تُسلَّم رسالة طابور بعد كل المحاولات');
    assert.equal(needsActionTitle(t.ar, 'ar', 'Queue message dead-lettered (AdminJob)'), 'لم تُسلَّم رسالة مهمة إدارية بعد كل المحاولات');
    assert.equal(needsActionTitle(t.ar, 'ar', 'Status: Website is down'), 'الحالة: الموقع متوقف');
    assert.equal(needsActionTitle(t.en, 'en', 'Status: Playback has a partial outage'), 'Status: Playback has a partial outage');
    assert.equal(needsActionTitle(t.ar, 'ar', 'Social post to Facebook failed'), 'فشل النشر على Facebook');
    assert.equal(needsActionTitle(t.ar, 'ar', 'Admin job failed: card.publish'), 'فشلت مهمة إدارية');
    assert.equal(needsActionTitle(t.ar, 'ar', 'Capacity: D1 database size over threshold'), 'السعة: حجم قاعدة بيانات D1 فوق الحد');
    assert.equal(needsActionTitle(t.ar, 'ar', 'Quran text not synced with Quran Foundation for 3 days'), 'لم يُزامَن النص القرآني مع Quran Foundation منذ ٣ أيام');
    assert.equal(needsActionTitle(t.ar, 'ar', 'Quran text deleted: not synced with Quran Foundation for 7 days'), 'حُذف النص القرآني: لم يُزامَن مع Quran Foundation منذ ٧ أيام');
    assert.equal(needsActionTitle(t.ar, 'ar', 'Capacity: D1 database reaches 70% of its size limit soon'), 'السعة: ستبلغ قاعدة بيانات D1 قريبًا ٧٠٪ من حدّ حجمها');
    assert.equal(needsActionTitle(t.en, 'en', 'Ops: CPU p99 over threshold'), 'Ops: CPU p99 over threshold');
    assert.equal(needsActionTitle(t.ar, 'ar', 'Ops: CPU p99 over threshold'), 'التشغيل: زمن المعالج عند المئين ٩٩ فوق الحد');
    assert.equal(needsActionTitle(t.ar, 'ar', "Today's caption budget is spent"), 'نفدت ميزانية الترجمات النصية لهذا اليوم');
    assert.equal(needsActionTitle(t.ar, 'ar', 'R2 transcode was stuck transcoding (re-queued automatically)'), 'علِق التحويل على R2 (أُعيد إلى الطابور تلقائيًا)');
  });

  it('an unknown title (a crash message) stays as stored', () => {
    assert.equal(needsActionTitle(t.ar, 'ar', "TypeError: Cannot read properties of undefined (reading 'id')"), "TypeError: Cannot read properties of undefined (reading 'id')");
    assert.equal(needsActionTitle(t.ar, 'ar', 'Status: Moon base is down'), 'Status: Moon base is down');
  });
});

describe('Needs action reasons', () => {
  it('transcode codes read as on the Delivery page, the stored words kept for Details', () => {
    const r = needsActionReason(t.ar, 'ar', { source: 'processing', title: 'R2 transcode failed (Bunny unaffected)', reason: 'container_stopped: exit 137 after 12 min' });
    assert.equal(r.text, ar.transcodeTroubleshoot.reasons.container_stopped);
    assert.equal(r.raw, 'container_stopped: exit 137 after 12 min');
  });

  it('caption, status-code and unknown reasons read as one localized line', () => {
    assert.equal(needsActionReason(t.ar, 'ar', { source: 'ai', title: 'Caption job failed', reason: 'Audio extraction failed: no stream' }).text, 'تعذّرت قراءة الصوت.');
    assert.equal(needsActionReason(t.ar, 'ar', { source: 'dlq', title: 'x', reason: 'processor /dlq/replay: 503 upstream' }).text, 'ردّت الخدمة بخطأ (٥٠٣).');
    const other = needsActionReason(t.ar, 'ar', { source: 'email', title: 'Contact email not sent', reason: 'Resend said no' });
    assert.equal(other.text, ar.needsActionCopy.reasons.source.email);
    assert.equal(other.raw, 'Resend said no');
    assert.deepEqual(needsActionReason(t.ar, 'ar', { source: 'email', title: 'x', reason: null }), { text: ar.errorsPage.causeNoReason, raw: null });
  });
});

describe('Free allowance alerts', () => {
  const facts: AllowanceAlertFacts = { basis: 'projection', meter: 'workers_cpu_ms', used: 15_000_000.4, included: 30e6, period: '2026-12-23', projectedCost: 0.34, scope: 'whole-account Analytics estimate' };

  it('the title says projected or used, in both languages', () => {
    const projected = allowanceAlertTitle(facts);
    assert.equal(needsActionTitle(t.en, 'en', projected), 'Free allowance projected to run out: Workers CPU time');
    assert.equal(needsActionTitle(t.ar, 'ar', projected), 'يُتوقّع نفاد الحصة المجانية: وقت معالج Workers');
    const used = allowanceAlertTitle({ ...facts, basis: 'use', used: 25.6e6 });
    assert.equal(needsActionTitle(t.en, 'en', used), 'Free allowance 85% used: Workers CPU time');
    assert.equal(needsActionTitle(t.ar, 'ar', used), `استُخدم ${formatPercent('ar', 0.85)} من الحصة المجانية: وقت معالج Workers`);
  });

  it('the reason has readable amounts with units, the stored words kept for Details', () => {
    const raw = allowanceAlertMessage(facts);
    const read = (locale: 'en' | 'ar', reason: string) => needsActionReason(t[locale], locale, { source: 'ops', title: 'x', reason });
    assert.deepEqual(read('en', raw), { text: '15M\u00a0ms of the included 30M\u00a0ms used in the billing period from Dec 23; $0.34 projected for the period.', raw });
    assert.equal(read('ar', raw).text, 'استُخدم ١٥\u00a0م\u00a0مللي\u00a0ثانية من أصل ٣٠\u00a0م\u00a0مللي\u00a0ثانية مشمولة في دورة الفوترة من ٢٣ ديسمبر، والتكلفة المتوقعة للدورة ٠٫٣٤\u00a0دولار\u00a0أمريكي.');
    assert.match(read('en', allowanceAlertMessage({ ...facts, projectedCost: null })).text, /too early in the period to project/);
  });

  it('names every meter as the Costs page does', () => {
    const plain = (names: Record<string, string>) => Object.fromEntries(Object.entries(names).map(([k, v]) => [k, v.replace(/\u00a0/g, ' ')]));
    assert.deepEqual(plain(CF_METER_NAMES.en), plain(en.costs.cloudflare.meters));
    assert.deepEqual(plain(CF_METER_NAMES.ar), plain(ar.costs.cloudflare.meters));
  });
});

describe('Retry results', () => {
  it('stored results fall into localized kinds', () => {
    const cases: [string, string][] = [
      ['Queued again', 'queued'],
      ['Queued again (3 emails)', 'queued'],
      ['Queued by Retry all', 'queuedRetryAll'],
      ['Transcode queued', 'queued'],
      ['Could not queue the email', 'couldNotQueue'],
      ['Retry all did not finish: queue down', 'retryAllDidNotFinish'],
      ['Retry did not finish; try again', 'retryDidNotFinish'],
      ['Skipped by Retry all: child safety items are retried by a super admin', 'skippedChildSafety'],
      ['Skipped by Retry all: its Retry needs a permission the admin who started the run does not have', 'skippedPermission'],
      ['processor /dlq/replay: 409 already replayed', 'stillFailing'],
      ['api-videos /internal/admin/jobs/retry: 202', 'done'],
      ['api-videos /internal/x: not found', 'notFound'],
      ['Nothing to resend (sent)', 'nothingToSend'],
      ['Message no longer exists', 'gone'],
      ['Not a contact email', 'cannotRetry'],
      ['Still failing: boom', 'stillFailing'],
      ['Something new', 'other'],
    ];
    for (const [result, kind] of cases) assert.equal(retryResultClass(result), kind, result);
    assert.equal(retryResultText(t.ar, 'Queued again'), 'أُعيدت إلى الطابور');
    for (const text of Object.values(ar.needsActionCopy.results)) assert.ok(!/[A-Za-z]/.test(text), text);
  });
});

describe('Blurring women', () => {
  const read = (locale: 'en' | 'ar', reason: string, source = 'processing') => needsActionReason(t[locale], locale, { source, title: 'x', reason }).text;

  it('a version that could not be made and the money say what viewers see, not "Video processing failed"', () => {
    for (const reason of ['Viewers see no picture for this video until it is made. It is tried again once a day, three times.', 'New videos show no picture until their fully blurred version is made. They are tried again once a day.']) {
      assert.equal(read('en', reason), reason);
      assert.match(read('ar', reason), /تُعاد المحاولة مرة كل يوم/);
    }
  });

  it('the daily item of the pictures keeps its numbers, dates and what to do', () => {
    const raw = 'Checks that failed: 2. These pictures stay grey until they are checked again. Public files that could not be removed: 3. They are tried again at least once a day; the log says why ("A public file is still to remove"). Decisions about a blur that could not be carried out: 4. They are tried again every hour ("A decision is still to carry out").';
    const waiting = ' Private originals that no picture names: 5, the first found on 2030-01-02. Each is deleted 7 days after it was found, the first on 2030-01-09. If the database was restored they can be the last originals. Ask the technical team to stop the clean-up if the database was restored.';
    assert.match(read('en', raw, 'ops'), /^Checks that failed: 2\. .*removed: 3\. .*carried out: 4\./);
    assert.doesNotMatch(read('en', raw, 'ops'), /originals|stopped/);
    for (const locale of ['en', 'ar'] as const) {
      const text = read(locale, raw + waiting + ' The clean-up of picture files is stopped. Ask the technical team to start it again once the rows are restored.', 'ops');
      for (const part of ['2030-01-02', '2030-01-09', locale === 'en' ? 'Ask the technical team to stop' : 'اطلب من الفريق التقني إيقاف', locale === 'en' ? 'is stopped' : 'متوقف']) assert.ok(text.includes(part), part);
    }
  });

  it("the Retry's answers", () => {
    assert.equal(retryResultClass('Blurred version queued'), 'queued');
    assert.equal(retryResultClass('No blurred version is missing now'), 'nothingToRetry');
    assert.equal(retryResultClass('Could not queue the blurred version'), 'couldNotQueue');
  });
});
