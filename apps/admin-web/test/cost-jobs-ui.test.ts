/**
 * The collector's manual triggers and their progress on the Costs pages (owner 2026-12-09): every run's line
 * (queued, reading N of M days, retrying, done, skipped, failed and why) in en and ar, Run now for every job,
 * Read again now for the Cloudflare tokens, the buttons only for super admins and disabled while a run is under way.
 */
import Module from 'node:module';
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import { COST_JOB_KINDS, COST_JOB_STALE_MS, COST_JOB_TIMED_OUT, type CostJobProgress } from '@al-ummah/shared-types';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { createTranslator } from '../src/i18n/translate';
import { opsFormats } from '../src/app/(protected)/operations/model';
import { anyActive, daySpansText, finishedSince, latestRunOf, mergeRuns, reconcileRuns, runLine, runsForCredential, unreadDays } from '../src/app/(protected)/costs/jobs-model';
import { BACKOFF_MAX_MS, startPolling, type PollerDeps, type RunsAnswer } from '../src/app/(protected)/costs/jobs-poller';

Object.assign(globalThis, { React });
const req = Module.createRequire(__filename);
function stub(name: string, exports: unknown) {
  const id = req.resolve(name);
  const mod = new Module(id);
  mod.filename = id;
  mod.loaded = true;
  mod.exports = exports;
  req.cache[id] = mod;
}
stub('next/navigation', {
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {}, back: () => {}, forward: () => {}, prefetch: () => {} }),
  usePathname: () => '/costs/connections',
  useSearchParams: () => new URLSearchParams(),
});
stub(req.resolve('../src/lib/api/costs.ts'), { getCostJobs: async () => ({ ok: true, data: [] }), runCostJob: async () => ({ ok: true, data: null }), readCostDaysAgain: async () => ({ ok: true, data: null }) });

// Live runs are judged against the clock (COST_JOB_STALE_MS), and Read again's jobs are yesterday's: both from now
const NOW = Date.now();
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();
const YESTERDAY = new Date(NOW - 86_400_000).toISOString().slice(0, 10);
const run = (extra: Partial<CostJobProgress> = {}): CostJobProgress => ({
  id: 'run-1',
  job: 'containers',
  day: YESTERDAY,
  credential: 'cloudflare_old',
  origin: 'read_again',
  status: 'queued',
  step: null,
  done: 0,
  total: 0,
  rangeFrom: null,
  rangeTo: null,
  attempts: 0,
  detail: null,
  unread: 0,
  queuedAt: ago(60),
  startedAt: null,
  finishedAt: null,
  updatedAt: ago(60),
  ...extra,
});
const reading = run({ status: 'running', step: 'earlier', done: 3, total: 5, rangeFrom: '2026-12-01', rangeTo: '2026-12-08', attempts: 1, startedAt: ago(55), updatedAt: ago(30) });

const lookup = (messages: unknown, key: string) => key.split('.').reduce<unknown>((n, p) => (n && typeof n === 'object' ? (n as Record<string, unknown>)[p] : undefined), messages);
const said = (locale: 'en' | 'ar', p: CostJobProgress) => {
  const t = createTranslator(locale);
  const line = runLine(p, t, opsFormats(locale), locale);
  return { ...line, text: t(`costs.jobs.status.${line.key}`, { ...line.values, time: 'TIME' }) };
};

describe('run lines', () => {
  it('every state has its line in English and Arabic', () => {
    for (const key of ['queued', 'runningDays', 'running', 'retrying', 'ok', 'okDays', 'okUnread', 'skipped', 'failed'])
      for (const m of [en, ar]) assert.equal(typeof lookup(m, `costs.jobs.status.${key}`), 'string', key);
    for (const job of COST_JOB_KINDS)
      for (const m of [en, ar]) {
        assert.equal(typeof lookup(m, `costs.jobs.names.${job}`), 'string', job);
        assert.equal(typeof lookup(m, `costs.jobs.about.${job}`), 'string', job);
      }
  });

  it('queued, reading with counts, retrying, done, skipped and failed with the reason (en)', () => {
    assert.deepEqual([said('en', run()).key, said('en', run()).tone], ['queued', 'info']);
    assert.equal(said('en', run()).text, 'Containers: queued TIME, waiting for the collector.'.replace('Containers', en.costs.jobs.names.containers));
    const r = said('en', reading);
    assert.equal(r.key, 'runningDays');
    assert.ok(r.text.includes('Dec 1 – 8'), r.text);
    assert.ok(r.text.includes('3 of 5 days done'), r.text);
    assert.equal(said('en', run({ status: 'running', total: 1, startedAt: ago(5) })).key, 'running');
    const retry = said('en', run({ status: 'retrying', attempts: 2, detail: 'HTTP 503' }));
    assert.equal(retry.tone, 'warn');
    assert.ok(retry.text.includes('try 2 failed') && retry.text.includes('HTTP 503'), retry.text);
    assert.equal(said('en', run({ status: 'ok', total: 1, done: 1 })).key, 'ok');
    const okDays = said('en', run({ status: 'ok', done: 5, total: 5, rangeFrom: '2026-12-01', rangeTo: '2026-12-08' }));
    assert.equal(okDays.key, 'okDays');
    assert.ok(okDays.text.includes('5 days read'), okDays.text);
    // Done with days still unread: partial, in the warning style, never a green "5 days read"
    const partial = said('en', run({ status: 'ok', done: 5, total: 5, unread: 4, rangeFrom: '2026-12-01', rangeTo: '2026-12-08' }));
    assert.deepEqual([partial.key, partial.tone], ['okUnread', 'warn']);
    assert.equal(partial.text, `${en.costs.jobs.names.containers}: done TIME; 4 days still not readable.`);
    assert.ok(said('en', run({ status: 'ok', unread: 1 })).text.endsWith('; 1 day still not readable.'));
    assert.ok(said('en', run({ status: 'skipped', detail: 'no Bunny key' })).text.includes('no Bunny key'));
    const failed = said('en', run({ status: 'failed', detail: 'the job was dead-lettered' }));
    assert.deepEqual([failed.key, failed.tone], ['failed', 'bad']);
    assert.ok(failed.text.includes('the job was dead-lettered'));
    // No reason recorded: says so, never an empty "failed: "
    assert.ok(!said('en', run({ status: 'failed' })).text.endsWith(': '));
  });

  it('Arabic: Arabic-Indic digits, ungrouped, and the day noun agreeing with its number', () => {
    const r = said('ar', reading);
    assert.ok(r.text.includes('١–٨ ديسمبر'), r.text);
    assert.ok(r.text.includes('اكتمل ٣ من ٥ أيام'), r.text);
    const big = said('ar', run({ status: 'running', step: 'earlier', done: 1200, total: 1500, rangeFrom: '2026-01-01', rangeTo: '2026-12-08' }));
    assert.ok(big.text.includes('١٢٠٠') && !/[0-9]/.test(big.text) && !big.text.includes('٬'), big.text);
    assert.ok(said('ar', run({ status: 'retrying', attempts: 2, detail: 'HTTP 503' })).text.includes('٢'));
  });

  // «من» takes the genitive (من يومين), the count after it agrees with its number; the same for 1, 2, 3 and 11
  const AR_COUNTS: [number, string, string, string][] = [
    // total, "done of total", okDays "قُرئ …", okUnread "تعذّرت قراءة …"
    [1, 'اكتمل ١ من يوم واحد', 'وقُرئ يوم واحد', 'تعذّرت قراءة يوم واحد'],
    [2, 'اكتمل ١ من يومين', 'وقُرئ يومان', 'تعذّرت قراءة يومين'],
    [3, 'اكتمل ١ من ٣ أيام', 'وقُرئ ٣ أيام', 'تعذّرت قراءة ٣ أيام'],
    [11, 'اكتمل ١ من ١١ يومًا', 'وقُرئ ١١ يومًا', 'تعذّرت قراءة ١١ يومًا'],
  ];
  for (const [n, running, read, unread] of AR_COUNTS) {
    it(`Arabic counts of ${n}: ${unread}`, () => {
      const range = { rangeFrom: '2026-12-01', rangeTo: '2026-12-12' };
      const f = opsFormats('ar');
      const t = createTranslator('ar');
      // The messages themselves, for every count (a run of one day says "done" without one, so the lines are checked directly)
      assert.ok(t('costs.jobs.status.runningDays', { job: 'J', range: 'R', done: 1, total: n }).includes(running));
      assert.ok(t('costs.jobs.status.okDays', { job: 'J', time: 'T', total: n }).includes(read));
      assert.ok(t('costs.jobs.status.okUnread', { job: 'J', time: 'T', unread: n }).includes(unread));
      // And through the run lines where they apply
      if (n > 1) assert.ok(said('ar', run({ status: 'running', step: 'earlier', done: 1, total: n, ...range })).text.includes(running));
      assert.ok(said('ar', run({ status: 'ok', done: n, total: Math.max(n, 2), unread: n, ...range })).text.includes(unread));
      assert.ok(!/[0-9]/.test(t('costs.jobs.status.runningDays', { job: 'J', range: f.day('2026-12-01'), done: 1, total: n })));
    });
  }

  it('Arabic: the days not read agree with their count (يوم واحد لم يُقرأ، يومان لم يُقرآ، ٣ أيام لم تُقرأ، ١١ يومًا لم تُقرأ)', () => {
    const ar_ = createTranslator('ar');
    const notRead = (count: number) => ar_('costs.ledger.notRead', { count, range: 'R' });
    assert.equal(notRead(1), 'يوم واحد لم يُقرأ (R)');
    assert.equal(notRead(2), 'يومان لم يُقرآ (R)');
    assert.equal(notRead(3), '٣ أيام لم تُقرأ (R)');
    assert.equal(notRead(11), '١١ يومًا لم تُقرأ (R)');
    assert.equal(notRead(100), '١٠٠ يوم لم تُقرأ (R)');
    const en_ = createTranslator('en');
    assert.equal(en_('costs.ledger.notRead', { count: 1, range: 'R' }), '1 day not read (R)');
    assert.equal(en_('costs.ledger.notRead', { count: 4, range: 'R' }), '4 days not read (R)');
    // Partial: neither gender nor number to agree with
    assert.equal(ar_('costs.ledger.quota.partial', { range: 'R' }), 'يحسب الأيام المقروءة فقط (دون R).');
  });
});

describe('the page’s runs', () => {
  it('merges by id keeping the newer copy, newest queued first; knows when one is under way and when it finished', () => {
    const a = run({ id: 'a', queuedAt: ago(120), updatedAt: ago(120) });
    const b = run({ id: 'b', job: 'ai', queuedAt: ago(60) });
    const merged = mergeRuns([a], [b, { ...a, status: 'ok', updatedAt: ago(90) }]);
    assert.deepEqual(merged.map((r) => [r.id, r.status]), [['b', 'queued'], ['a', 'ok']]);
    // An older copy never replaces a newer one
    assert.equal(mergeRuns(merged, [a]).find((r) => r.id === 'a')!.status, 'ok');
    assert.ok(anyActive([a]) && !anyActive([{ ...a, status: 'failed' }]));
    assert.ok(finishedSince([a], [{ ...a, status: 'ok' }]));
    assert.ok(!finishedSince([a], [a]));
    assert.equal(latestRunOf(merged, 'ai')!.id, 'b');
    assert.equal(latestRunOf(merged, 'plans'), null);
  });

  it('a run that has not moved for COST_JOB_STALE_MS is not waited on', () => {
    assert.ok(anyActive([run({ status: 'running', updatedAt: ago(29 * 60) })]));
    assert.ok(!anyActive([run({ status: 'running', updatedAt: ago(31 * 60) })]));
    assert.ok(!anyActive([run({ status: 'queued', updatedAt: ago(COST_JOB_STALE_MS / 1000 + 1) })]));
  });

  it('the server’s list replaces the page’s: a run it no longer returns is dropped, one the page just added (keep) is kept', () => {
    const gone = run({ id: 'gone', queuedAt: ago(3600), updatedAt: ago(3600) });
    // Its queuedAt is an hour off (the server's clock): only keep() decides, never queuedAt against the browser's clock
    const fresh = run({ id: 'fresh', queuedAt: ago(3600), updatedAt: ago(3600) });
    const kept = run({ id: 'kept', status: 'running', updatedAt: ago(30) });
    const next = reconcileRuns([gone, fresh, kept], [{ ...kept, status: 'ok', updatedAt: ago(1) }], (id) => id === 'fresh');
    assert.deepEqual(next.map((r) => [r.id, r.status]).sort(), [['fresh', 'queued'], ['kept', 'ok']]);
  });

  it('Read again matches the re-read jobs for its credential, whoever started them (a press hands those back)', () => {
    const now = new Date(NOW);
    const runNow = run({ id: 'rn', credential: null, origin: 'run_now' });
    const otherToken = run({ id: 'ot', job: 'ai', credential: 'cloudflare' });
    const olderDay = run({ id: 'od', credential: null, day: '2026-01-01' });
    const bunny = run({ id: 'bn', job: 'bunny', credential: null });
    assert.deepEqual(runsForCredential([runNow, otherToken, olderDay, bunny], 'cloudflare_old', now).map((r) => r.id).sort(), ['ot', 'rn']);
  });

  it('days not read that are not one run are said as separate spans', () => {
    const f = opsFormats('en');
    assert.equal(daySpansText(['2026-12-04', '2026-12-01', '2026-12-02'], f, 'en', ', '), 'Dec 1 – 2, Dec 4');
    assert.equal(daySpansText(['2026-12-01', '2026-12-02', '2026-12-03'], f, 'en', ', '), 'Dec 1 – 3');
    const fa = opsFormats('ar');
    assert.equal(daySpansText(['2026-12-01', '2026-12-03'], fa, 'ar', '، '), `${fa.day('2026-12-01')}، ${fa.day('2026-12-03')}`);
  });

  it('the days not read are the no-access days, oldest first', () => {
    assert.deepEqual(unreadDays([{ day: '2026-12-01', provenance: 'no_access' }, { day: '2026-12-02', provenance: 'final' }, { day: '2026-12-03', provenance: 'no_access' }]), ['2026-12-01', '2026-12-03']);
  });
});

describe('Run now and Read again now', () => {
  let CollectorJobs: typeof import('../src/app/(protected)/costs/CostJobs').CollectorJobs;
  let ReadAgain: typeof import('../src/app/(protected)/costs/CostJobs').ReadAgain;
  let I18nProvider: typeof import('../src/i18n/I18nProvider').I18nProvider;
  let HelpTips: typeof import('../src/components/help/HelpTips').HelpTips;
  let tipsFor: typeof import('../src/lib/help/content').tipsFor;
  before(async () => {
    ({ CollectorJobs, ReadAgain } = await import('../src/app/(protected)/costs/CostJobs'));
    ({ I18nProvider } = await import('../src/i18n/I18nProvider'));
    ({ HelpTips } = await import('../src/components/help/HelpTips'));
    ({ tipsFor } = await import('../src/lib/help/content'));
  });
  const render = (locale: 'en' | 'ar', el: React.ReactElement) =>
    renderToStaticMarkup(React.createElement(I18nProvider, { locale, theme: null } as never, React.createElement(HelpTips, { tips: tipsFor(locale, 'costs-collection') } as never, el)) as never);

  for (const locale of ['en', 'ar'] as const) {
    it(`every collector job has Run now for a super admin, with its last run and a help tip (${locale})`, () => {
      const html = render(locale, React.createElement(CollectorJobs, { initial: [reading, run({ id: 'p', job: 'plans', status: 'failed', detail: 'HTTP 403' })], canManage: true }));
      for (const job of COST_JOB_KINDS) assert.ok(html.includes(`data-testid="costs-job-${job}-run-now"`), job);
      // Containers is reading: its button is disabled (no confirm prompt, no second run); the others are not
      assert.match(html, /<button[^>]*disabled=""[^>]*data-testid="costs-job-containers-run-now"/);
      assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*data-testid="costs-job-hourly-run-now"/);
      assert.match(html, /data-testid="costs-job-containers-run"[^>]*data-status="running"[^>]*data-done="3"[^>]*data-total="5"/);
      assert.ok(html.includes('role="progressbar"'));
      assert.match(html, /data-testid="costs-job-plans-run"[^>]*data-status="failed"/);
      assert.ok(html.includes('HTTP 403'));
      assert.ok(html.includes('aria-live="polite"'));
      assert.ok(!html.includes('confirm('));
      assert.ok(html.includes(locale === 'en' ? 'Run now' : 'شغّل الآن'));
    });
  }

  it('an admin sees the runs and no buttons', () => {
    const html = render('en', React.createElement(CollectorJobs, { initial: [reading], canManage: false }));
    assert.ok(!html.includes('-run-now"'));
    assert.ok(html.includes('data-testid="costs-job-containers-run"'));
  });

  it('Read again now: for the Cloudflare tokens only, disabled while their run is under way, with each job’s progress', () => {
    const idle = render('en', React.createElement(ReadAgain, { credential: 'cloudflare_old', initial: [], canManage: true, testId: 'ra' }));
    assert.match(idle, /<button[^>]*data-testid="ra-button"/);
    assert.doesNotMatch(idle, /disabled=""/);
    assert.ok(idle.includes('Read again now'));
    const busy = render('ar', React.createElement(ReadAgain, { credential: 'cloudflare_old', initial: [reading, run({ id: 'ai', job: 'ai', status: 'queued' })], canManage: true, testId: 'ra' }));
    assert.match(busy, /<button[^>]*disabled=""[^>]*data-testid="ra-button"/);
    assert.match(busy, /data-testid="ra-run-containers"[^>]*data-status="running"/);
    assert.match(busy, /data-testid="ra-run-ai"[^>]*data-status="queued"/);
    assert.ok(busy.includes('أعِد القراءة الآن'));
    // The other Cloudflare token's re-read is the same job and day: a press of this one hands it back, so it shows and waits on it
    assert.match(render('en', React.createElement(ReadAgain, { credential: 'cloudflare', initial: [reading], canManage: true, testId: 'ra' })), /<button[^>]*disabled=""[^>]*data-testid="ra-button"/);
    // So does a Run now of Containers for that day; a run of another day or job does not
    assert.match(render('en', React.createElement(ReadAgain, { credential: 'cloudflare_old', initial: [{ ...reading, credential: null, origin: 'run_now' }], canManage: true, testId: 'ra' })), /<button[^>]*disabled=""[^>]*data-testid="ra-button"/);
    assert.ok(!render('en', React.createElement(ReadAgain, { credential: 'cloudflare_old', initial: [{ ...reading, credential: null, day: '2026-01-01' }], canManage: true, testId: 'ra' })).includes('ra-run-'));
    // A run lost for COST_JOB_STALE_MS does not keep the button disabled
    assert.doesNotMatch(render('en', React.createElement(ReadAgain, { credential: 'cloudflare_old', initial: [{ ...reading, updatedAt: ago(3600) }], canManage: true, testId: 'ra' })), /disabled=""/);
    // Bunny's days are never read again by a job: no button
    assert.equal(render('en', React.createElement(ReadAgain, { credential: 'bunny', initial: [], canManage: true, testId: 'ra' })), '');
  });
});

describe('a run’s line as the page renders it', () => {
  let RunProgressLine: typeof import('../src/app/(protected)/costs/CostJobs').RunProgressLine;
  let I18nProvider: typeof import('../src/i18n/I18nProvider').I18nProvider;
  before(async () => {
    ({ RunProgressLine } = await import('../src/app/(protected)/costs/CostJobs'));
    ({ I18nProvider } = await import('../src/i18n/I18nProvider'));
  });
  /** The rendered line's text, what the viewer reads: the markup parsed into a DOM (jsdom) and its textContent, never a regex over HTML. */
  const shown = (locale: 'en' | 'ar', p: CostJobProgress) => {
    const html = renderToStaticMarkup(React.createElement(I18nProvider, { locale, theme: null } as never, React.createElement(RunProgressLine, { run: p, testId: 'line', help: false })) as never);
    const line = JSDOM.fragment(html).querySelector('[data-testid="line"]');
    assert.ok(line, 'the line is rendered');
    return line.textContent ?? '';
  };
  const range = { rangeFrom: '2026-12-01', rangeTo: '2026-12-12' };
  const runningOf = (n: number) => run({ status: 'running', step: 'earlier', done: 1, total: n, ...range });
  const okOf = (n: number) => run({ status: 'ok', done: n, total: n, ...range, finishedAt: ago(5) });
  const unreadOf = (n: number) => run({ status: 'ok', done: n, total: Math.max(2, n), unread: n, ...range, finishedAt: ago(5) });

  // [n, running "done of total", okDays, okUnread]; a run of one day has no count to say (running / done)
  const EN: [number, string | null, string | null, string][] = [
    [1, null, null, '1 day still not readable'],
    [2, '1 of 2 days done', '2 days read', '2 days still not readable'],
    [3, '1 of 3 days done', '3 days read', '3 days still not readable'],
    [11, '1 of 11 days done', '11 days read', '11 days still not readable'],
    [100, '1 of 100 days done', '100 days read', '100 days still not readable'],
  ];
  const AR: [number, string | null, string | null, string][] = [
    [1, null, null, 'تعذّرت قراءة يوم واحد'],
    [2, 'اكتمل ١ من يومين', 'وقُرئ يومان', 'تعذّرت قراءة يومين'],
    [3, 'اكتمل ١ من ٣ أيام', 'وقُرئ ٣ أيام', 'تعذّرت قراءة ٣ أيام'],
    [11, 'اكتمل ١ من ١١ يومًا', 'وقُرئ ١١ يومًا', 'تعذّرت قراءة ١١ يومًا'],
    [100, 'اكتمل ١ من ١٠٠ يوم', 'وقُرئ ١٠٠ يوم', 'تعذّرت قراءة ١٠٠ يوم'],
  ];
  for (const [locale, rows] of [['en', EN], ['ar', AR]] as const) {
    for (const [n, running, read, unread] of rows) {
      it(`${locale}, ${n}: the plural and the digits come out in the rendered line`, () => {
        if (running) assert.ok(shown(locale, runningOf(n)).includes(running), shown(locale, runningOf(n)));
        else assert.ok(shown(locale, runningOf(n)).includes(locale === 'en' ? 'running since' : 'تعمل منذ'));
        if (read) assert.ok(shown(locale, okOf(n)).includes(read), shown(locale, okOf(n)));
        else {
          // A run of one day: the plain "done" line, no count
          const one = shown(locale, okOf(n));
          const name = createTranslator(locale)('costs.jobs.names.containers');
          assert.ok(one.includes(`${name}: ${locale === 'en' ? 'done ' : 'اكتملت '}`), one);
          assert.ok(!one.includes(locale === 'en' ? 'read.' : 'قُرئ'), one);
        }
        assert.ok(shown(locale, unreadOf(n)).includes(unread), shown(locale, unreadOf(n)));
        if (locale === 'ar') for (const p of [runningOf(n), okOf(n), unreadOf(n)]) assert.ok(!/[0-9]/.test(shown('ar', p)), shown('ar', p));
      });
    }
  }

  it('retrying says its attempt in the locale’s digits, with the reason as written', () => {
    const p = run({ status: 'retrying', attempts: 2, detail: 'HTTP 503' });
    assert.ok(shown('en', p).includes('try 2 failed, trying again: HTTP 503'), shown('en', p));
    const a = shown('ar', p);
    assert.ok(a.includes('فشلت المحاولة ٢، وتُعاد: HTTP 503'), a);
  });

  it('a run closed as timed out says so in the viewer’s language', () => {
    const p = run({ status: 'failed', detail: COST_JOB_TIMED_OUT, finishedAt: ago(5) });
    assert.ok(shown('en', p).includes('timed out waiting for the collector'));
    assert.ok(shown('ar', p).includes('انتهت مهلة انتظار الجامع'), shown('ar', p));
  });
});

describe('polling the runs', () => {
  /** A fake browser: timers run when the test advances the clock; visibility and the server are the test's. */
  function harness(initial: CostJobProgress[], answers: (RunsAnswer | Error | (() => RunsAnswer))[]) {
    let now = NOW;
    let hidden = false;
    let runs = initial;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let nextId = 1;
    const runListeners = new Set<() => void>();
    const visListeners = new Set<() => void>();
    const log: string[] = [];
    const deps: PollerDeps = {
      fetchRuns: async () => {
        log.push(`fetch@${now - NOW}`);
        const next = answers.shift() ?? { ok: true, data: runs };
        // A function answers while the request is in flight (a button can add a run meanwhile)
        const a = typeof next === 'function' ? next() : next;
        if (a instanceof Error) throw a;
        return a;
      },
      getRuns: () => runs,
      setRuns: (next) => {
        runs = next;
        for (const l of runListeners) l();
      },
      onRunsChange: (cb) => {
        runListeners.add(cb);
        return () => void runListeners.delete(cb);
      },
      refresh: () => void log.push(`refresh@${now - NOW}`),
      hidden: () => hidden,
      onVisibility: (cb) => {
        visListeners.add(cb);
        return () => void visListeners.delete(cb);
      },
      now: () => now,
      random: () => 0.5,
      setTimer: (fn, ms) => {
        timers.set(nextId, { at: now + ms, fn });
        return nextId++;
      },
      clearTimer: (h) => void timers.delete(h as number),
    };
    const settle = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    const advance = async (ms: number) => {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await settle();
      }
      now = end;
    };
    const setHidden = (h: boolean) => {
      hidden = h;
      for (const l of [...visListeners]) l();
    };
    return {
      deps,
      advance,
      settle,
      setHidden,
      log,
      timers,
      runs: () => runs,
      addRun: (r: CostJobProgress) => deps.setRuns([r, ...runs]),
      /** Time passing while a request is out (a slow answer), no timer fired. */
      skew: (ms: number) => void (now += ms),
    };
  }
  const iso = (ms: number) => new Date(NOW + ms).toISOString();
  const live = () => run({ id: 'live', status: 'running', updatedAt: iso(0), queuedAt: iso(0) });

  it('polls every few seconds while a run is live, refreshes once when it finishes, then goes idle until a button adds one', async () => {
    const r = live();
    const h = harness([r], [{ ok: true, data: [r] }, { ok: true, data: [{ ...r, status: 'ok', updatedAt: iso(6000) }] }]);
    const p = startPolling(h.deps);
    assert.equal(p.state(), 'waiting');
    await h.advance(10_000);
    assert.deepEqual(h.log, ['fetch@3000', 'fetch@6000', 'refresh@6000']);
    assert.equal(p.state(), 'idle');
    await h.advance(60_000);
    assert.equal(h.log.length, 3, 'nothing is asked while nothing is live');
    h.addRun(run({ id: 'new', status: 'queued', queuedAt: iso(70_000), updatedAt: iso(70_000) }));
    assert.equal(p.state(), 'waiting');
    p.stop();
    assert.equal(p.state(), 'stopped');
  });

  it('a hidden tab asks nothing and refreshes nothing; visible again, it asks at once and refreshes then', async () => {
    const r = live();
    const h = harness([r], [{ ok: true, data: [{ ...r, status: 'ok', updatedAt: iso(1000) }] }]);
    const p = startPolling(h.deps);
    h.setHidden(true);
    assert.equal(p.state(), 'paused');
    assert.equal(h.timers.size, 0, 'no timer while hidden');
    await h.advance(120_000);
    assert.deepEqual(h.log, []);
    h.setHidden(false);
    await h.advance(1000);
    assert.deepEqual(h.log, ['fetch@120250', 'refresh@120250']);
    p.stop();
  });

  it('a run that finishes while the tab goes hidden mid-request refreshes only once it is visible', async () => {
    const r = live();
    const h = harness([r], []);
    let release!: (a: RunsAnswer) => void;
    h.deps.fetchRuns = () => new Promise((res) => (release = res));
    const p = startPolling(h.deps);
    await h.advance(3000);
    h.setHidden(true);
    release({ ok: true, data: [{ ...r, status: 'ok', updatedAt: iso(3500) }] });
    await h.settle();
    assert.deepEqual(h.log, []);
    h.setHidden(false);
    assert.deepEqual(h.log, ['refresh@3000']);
    p.stop();
  });

  it('ticks are jittered (±20%), so many tabs do not ask in step', () => {
    const at: number[] = [];
    for (const random of [0, 1]) {
      const h = harness([live()], []);
      h.deps.random = () => random;
      const p = startPolling(h.deps);
      at.push([...h.timers.values()][0]!.at - NOW);
      p.stop();
    }
    assert.deepEqual(at, [2400, 3600]);
  });

  it('401/403 stops for good; other failures back off, never past BACKOFF_MAX_MS, and recover', async () => {
    const r = live();
    const stopped = harness([r], [{ ok: false, status: 401 }]);
    const p1 = startPolling(stopped.deps);
    await stopped.advance(3000);
    assert.equal(p1.state(), 'stopped');
    await stopped.advance(600_000);
    assert.equal(stopped.log.length, 1);
    stopped.addRun(run({ id: 'x', status: 'queued', updatedAt: iso(600_000) }));
    assert.equal(stopped.timers.size, 0, 'a stopped poller is not woken');

    const flaky = harness([r], [{ ok: false, status: 503 }, new Error('network'), { ok: false, status: 500 }, { ok: true, data: [r] }]);
    const p2 = startPolling(flaky.deps);
    await flaky.advance(3000 + 6000 + 12_000 + 24_000 + 3000);
    // 3 s, then 6, 12 and 24 s after each failure, then the normal 3 s
    assert.deepEqual(flaky.log, ['fetch@3000', 'fetch@9000', 'fetch@21000', 'fetch@45000', 'fetch@48000']);
    p2.stop();

    const longRun = { ...r, updatedAt: iso(20 * 60_000) };
    const down = harness([longRun], Array.from({ length: 12 }, () => ({ ok: false, status: 502 }) as RunsAnswer));
    const p3 = startPolling(down.deps);
    await down.advance(600_000);
    const at = down.log.map((l) => Number(l.split('@')[1]));
    assert.ok(at.length > 5);
    assert.ok(at.slice(1).every((t, i) => t - at[i]! <= BACKOFF_MAX_MS * 1.2), String(at));
    p3.stop();
  });

  it('runs the server no longer returns are dropped once the page has had them JUST_QUEUED_MS (by the browser’s clock)', async () => {
    const old = run({ id: 'old', status: 'running', queuedAt: iso(-3_600_000), updatedAt: iso(0) });
    const h = harness([old], [{ ok: true, data: [] }, { ok: true, data: [] }, { ok: true, data: [] }, { ok: true, data: [] }]);
    const p = startPolling(h.deps);
    await h.advance(9000);
    assert.deepEqual(h.runs().map((r) => r.id), ['old'], 'seen less than 10 s ago: kept');
    await h.advance(3000);
    assert.deepEqual(h.runs(), []);
    assert.equal(p.state(), 'idle');
    p.stop();
  });

  it('a run added while the request is in flight survives that answer, whatever the server’s clock says', async () => {
    const r = live();
    // The server's clock is an hour behind the browser's: the new run's queuedAt is an hour "old"
    const added = run({ id: 'added', status: 'queued', queuedAt: iso(-3_600_000), updatedAt: iso(0) });
    const answers: (RunsAnswer | (() => RunsAnswer))[] = [
      // The press lands while the first request is out; the answer predates it
      () => {
        h.addRun(added);
        return { ok: true, data: [r] };
      },
    ];
    const h = harness([r], answers);
    const p = startPolling(h.deps);
    await h.advance(3000);
    assert.deepEqual(h.runs().map((x) => x.id).sort(), ['added', 'live']);
    // The server's later lists have it: it follows them
    answers.push({ ok: true, data: [r, { ...added, status: 'running', updatedAt: iso(5000) }] });
    await h.advance(3000);
    assert.equal(h.runs().find((x) => x.id === 'added')!.status, 'running');
    p.stop();
  });

  it('the last live run going stale re-renders the page (its buttons wake up) and the poller idles', async () => {
    const r = live();
    const h = harness([r], []);
    const emits: number[] = [];
    let now = 0;
    const real = h.deps.now;
    h.deps.now = () => (now = real());
    const p = startPolling(h.deps);
    h.deps.onRunsChange(() => void emits.push(now - NOW));
    await h.advance(COST_JOB_STALE_MS + 30_000);
    const fetches = h.log.filter((l) => l.startsWith('fetch@')).map((l) => Number(l.slice(6)));
    const lastFetch = fetches[fetches.length - 1]!;
    assert.ok(lastFetch <= COST_JOB_STALE_MS, `no request once stale (${lastFetch})`);
    // One more update after the last request: the tick that found it stale
    assert.ok(emits[emits.length - 1]! > lastFetch, `${emits.slice(-3)} after ${lastFetch}`);
    assert.ok(!anyActive(h.runs(), NOW + COST_JOB_STALE_MS + 30_000));
    assert.equal(p.state(), 'idle');
    p.stop();
  });

  it('a failed poll after the last live run went stale re-renders the page (its buttons wake up) and stops asking', async () => {
    const r = live();
    // The run's last move was 29 min 55 s ago: live when the poll at +3 s starts; the answer takes 5 s and fails, by when it is stale
    const nearlyStale = { ...r, updatedAt: iso(-(COST_JOB_STALE_MS - 5000)) };
    const answers: (() => RunsAnswer)[] = [
      () => {
        h.skew(5000);
        return { ok: false, status: 502 };
      },
    ];
    const h = harness([nearlyStale], answers);
    const emits: number[] = [];
    const p = startPolling(h.deps);
    h.deps.onRunsChange(() => void emits.push(h.log.length));
    await h.advance(3000);
    assert.deepEqual(h.log, ['fetch@3000']);
    assert.equal(emits.length, 1, 'one update after the failure');
    assert.ok(!anyActive(h.runs(), NOW + 8000));
    await h.advance(120_000);
    assert.deepEqual(h.log, ['fetch@3000'], 'no backoff retry once nothing is live');
    assert.equal(p.state(), 'idle');
    p.stop();
  });

  it('back in a tab hidden past COST_JOB_STALE_MS, a run still said running is asked about once', async () => {
    const r = live();
    const h = harness([r], [{ ok: true, data: [r] }, { ok: true, data: [{ ...r, status: 'ok', updatedAt: iso(60_000) }] }]);
    const p = startPolling(h.deps);
    await h.advance(3000);
    h.setHidden(true);
    await h.advance(COST_JOB_STALE_MS + 60_000);
    assert.deepEqual(h.log, ['fetch@3000']);
    h.setHidden(false);
    await h.advance(1000);
    assert.equal(h.log[1], `fetch@${COST_JOB_STALE_MS + 63_000 + 250}`);
    assert.equal(h.runs()[0]!.status, 'ok');
    assert.ok(h.log.includes(`refresh@${COST_JOB_STALE_MS + 63_250}`));
    // Nothing still claims to run: no further requests
    await h.advance(30_000);
    assert.equal(h.log.filter((l) => l.startsWith('fetch@')).length, 2);
    p.stop();
  });
});
