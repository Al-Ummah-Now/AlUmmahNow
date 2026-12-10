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
import { COST_JOB_KINDS, type CostJobProgress } from '@al-ummah/shared-types';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { createTranslator } from '../src/i18n/translate';
import { opsFormats } from '../src/app/(protected)/operations/model';
import { anyActive, finishedSince, latestRunOf, mergeRuns, runLine, runsForCredential, unreadDays } from '../src/app/(protected)/costs/jobs-model';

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

const run = (extra: Partial<CostJobProgress> = {}): CostJobProgress => ({
  id: 'run-1',
  job: 'containers',
  day: '2026-12-08',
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
  queuedAt: '2026-12-09T08:00:00Z',
  startedAt: null,
  finishedAt: null,
  updatedAt: '2026-12-09T08:00:00Z',
  ...extra,
});
const reading = run({ status: 'running', step: 'earlier', done: 3, total: 5, rangeFrom: '2026-12-01', rangeTo: '2026-12-08', attempts: 1, startedAt: '2026-12-09T08:00:05Z', updatedAt: '2026-12-09T08:00:30Z' });

const lookup = (messages: unknown, key: string) => key.split('.').reduce<unknown>((n, p) => (n && typeof n === 'object' ? (n as Record<string, unknown>)[p] : undefined), messages);
const said = (locale: 'en' | 'ar', p: CostJobProgress) => {
  const t = createTranslator(locale);
  const line = runLine(p, t, opsFormats(locale), locale);
  return { ...line, text: t(`costs.jobs.status.${line.key}`, { ...line.values, time: 'TIME' }) };
};

describe('run lines', () => {
  it('every state has its line in English and Arabic', () => {
    for (const key of ['queued', 'runningDays', 'running', 'retrying', 'ok', 'okDays', 'skipped', 'failed'])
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
    assert.ok(r.text.includes('3 of 5 days done'), r.text);
    assert.equal(said('en', run({ status: 'running', total: 1, startedAt: '2026-12-09T08:00:05Z' })).key, 'running');
    const retry = said('en', run({ status: 'retrying', attempts: 2, detail: 'HTTP 503' }));
    assert.equal(retry.tone, 'warn');
    assert.ok(retry.text.includes('try 2 failed') && retry.text.includes('HTTP 503'), retry.text);
    assert.equal(said('en', run({ status: 'ok', total: 1, done: 1 })).key, 'ok');
    const okDays = said('en', run({ status: 'ok', done: 5, total: 5, rangeFrom: '2026-12-01', rangeTo: '2026-12-08' }));
    assert.equal(okDays.key, 'okDays');
    assert.ok(okDays.text.includes('5 days read'), okDays.text);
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
    assert.ok(r.text.includes('اكتمل ٣ من ٥ أيام'), r.text);
    const big = said('ar', run({ status: 'running', step: 'earlier', done: 1200, total: 1500, rangeFrom: '2026-01-01', rangeTo: '2026-12-08' }));
    assert.ok(big.text.includes('١٢٠٠') && !/[0-9]/.test(big.text) && !big.text.includes('٬'), big.text);
    assert.ok(said('ar', run({ status: 'ok', done: 1, total: 2, rangeFrom: '2026-12-01', rangeTo: '2026-12-02' })).text.includes('يومان'));
    assert.ok(said('ar', run({ status: 'retrying', attempts: 2, detail: 'HTTP 503' })).text.includes('٢'));
  });
});

describe('the page’s runs', () => {
  it('merges by id keeping the newer copy, newest queued first; knows when one is under way and when it finished', () => {
    const a = run({ id: 'a', queuedAt: '2026-12-09T08:00:00Z' });
    const b = run({ id: 'b', job: 'ai', queuedAt: '2026-12-09T09:00:00Z' });
    const merged = mergeRuns([a], [b, { ...a, status: 'ok', updatedAt: '2026-12-09T08:05:00Z' }]);
    assert.deepEqual(merged.map((r) => [r.id, r.status]), [['b', 'queued'], ['a', 'ok']]);
    // An older copy never replaces a newer one
    assert.equal(mergeRuns(merged, [a]).find((r) => r.id === 'a')!.status, 'ok');
    assert.ok(anyActive([a]) && !anyActive([{ ...a, status: 'failed' }]));
    assert.ok(finishedSince([a], [{ ...a, status: 'ok' }]));
    assert.ok(!finishedSince([a], [a]));
    assert.equal(latestRunOf(merged, 'ai')!.id, 'b');
    assert.equal(latestRunOf(merged, 'plans'), null);
    assert.deepEqual(runsForCredential([...merged, run({ id: 'c', credential: 'cloudflare' })], 'cloudflare_old').map((r) => r.id), ['b', 'a']);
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
    // Another credential's runs are not this one's
    assert.ok(!render('en', React.createElement(ReadAgain, { credential: 'cloudflare', initial: [reading], canManage: true, testId: 'ra' })).includes('ra-run-'));
    // Bunny's days are never read again by a job: no button
    assert.equal(render('en', React.createElement(ReadAgain, { credential: 'bunny', initial: [], canManage: true, testId: 'ra' })), '');
  });
});
