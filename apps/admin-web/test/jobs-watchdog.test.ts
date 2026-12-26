/**
 * Operations › Jobs › Stalled-job check (super admins; #2458 review S3): its last run with who ran it and what it
 * did, and Check now (busy while it runs, the result in the polite region with focus there, a failure in the alert
 * region). Also the copy in both languages and the page wiring (super admins only, a read failure says so).
 */
import { textWithoutPopovers } from './support/visible-text';
import { routerCalls } from './support/next-navigation-stub';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import type { WatchdogRun } from '../src/lib/api/content-types';
import { assertSameElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;

const run = (over: Partial<WatchdogRun> = {}): WatchdogRun => ({ at: '2026-12-10T12:00:00.000Z', by: 'cron', checked: 3, resent: 2, stopped: 1, more: false, ...over });

const calls = { runs: 0 };
let runAnswer: () => unknown = () => ({ ok: true, data: { last: run({ by: 'admin-7', checked: 1200, resent: 1, stopped: 0 }) } });
const require = Module.createRequire(__filename);
const apiId = require.resolve('../src/lib/api/content');
const stub = new Module(apiId);
stub.filename = apiId;
stub.loaded = true;
stub.exports = { runJobsWatchdog: async () => (calls.runs++, runAnswer()) };
require.cache[apiId] = stub;

describe('Stalled-job check', () => {
  let dom: JSDOM;
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'getComputedStyle'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.fetch = async (url: string) => {
      if (!String(url).startsWith('/api/names')) return new Response('{}', { status: 503 });
      const users = { 'admin-7': { id: 'admin-7', found: true, name: 'Yusuf Rahman', userName: null, email: 'yusuf@example.test' } };
      return new Response(JSON.stringify({ result: { users, items: {} } }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
  });
  after(() => dom.window.close());
  beforeEach(() => {
    calls.runs = 0;
    routerCalls.length = 0;
    runAnswer = () => ({ ok: true, data: { last: run({ by: 'admin-7', checked: 1200, resent: 1, stopped: 0 }) } });
  });

  async function mount(initial: WatchdogRun | null, locale: 'en' | 'ar' = 'en') {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('../src/i18n/I18nProvider');
    const { JobsWatchdog } = await import('../src/components/content/JobsWatchdog');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () => root.render(React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale, theme: 'dark' }, React.createElement(JobsWatchdog, { initial }))));
    const q = (sel: string) => container.querySelector<HTMLElement>(sel);
    const click = (el: HTMLElement) => React.act(async () => void el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })));
    return { q, click, unmount: () => React.act(async () => root.unmount()) };
  }

  it('says it has not run yet; a run by the schedule says so, with what it did', async () => {
    let r = await mount(null);
    assert.equal(r.q('[data-testid="jobs-watchdog-never"]')!.textContent, en.jobs.watchdogNever);
    await r.unmount();
    r = await mount(run({ more: true }));
    const text = textWithoutPopovers(r.q('[data-testid="jobs-watchdog-last"]')!);
    assert.ok(text.includes('Run by the 10-minute schedule.'));
    assert.ok(text.includes('3 stalled, 2 sent again, 1 stopped.'));
    assert.ok(text.includes(en.jobs.watchdogMore));
    await r.unmount();
  });

  it('Check now: busy with its visible label, then the result by name in the polite region, focused; jobs it touched refresh the list', async () => {
    let answer!: (value: unknown) => void;
    runAnswer = () => new Promise((resolve) => (answer = resolve));
    const r = await mount(null);
    const button = r.q('[data-testid="jobs-watchdog-run"]')!;
    assert.equal(button.textContent, en.jobs.watchdogRun);
    await r.click(button);
    assert.equal(button.getAttribute('aria-busy'), 'true');
    assert.equal(button.textContent, en.jobs.watchdogRunning);
    await r.click(button);
    assert.equal(calls.runs, 1, 'one run per press');
    await React.act(async () => answer({ ok: true, data: { last: run({ by: 'admin-7', checked: 1200, resent: 1, stopped: 0 }) } }));
    await React.act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
    assert.equal(button.getAttribute('aria-busy'), null);
    const status = r.q('[data-testid="jobs-watchdog-status"]')!;
    assert.equal(status.getAttribute('role'), 'status');
    assertSameElement(document.activeElement, status);
    const text = textWithoutPopovers(r.q('[data-testid="jobs-watchdog-last"]')!);
    assert.ok(text.includes('Run by Yusuf Rahman.'), text);
    assert.ok(!text.includes('@'), 'no email');
    assert.ok(text.includes('1200 stalled') || text.includes('1,200 stalled'));
    assert.equal(r.q('[data-testid="jobs-watchdog-done"]')!.textContent, en.jobs.watchdogDone);
    assert.ok(routerCalls.includes('refresh'));
    await r.unmount();
  });

  it('a refused run says so in the alert region, focused', async () => {
    runAnswer = () => ({ ok: false, status: 403, error: 'Super admins only' });
    const r = await mount(run());
    await r.click(r.q('[data-testid="jobs-watchdog-run"]')!);
    const alert = r.q('[data-testid="jobs-watchdog-alert"]')!;
    assert.equal(alert.getAttribute('role'), 'alert');
    assert.equal(alert.textContent, en.jobs.watchdogFailed);
    assertSameElement(document.activeElement, alert);
    await r.unmount();
  });

  it('Arabic: Arabic-Indic digits, never grouped', async () => {
    const r = await mount(run({ checked: 1200 }), 'ar');
    const text = textWithoutPopovers(r.q('[data-testid="jobs-watchdog-last"]')!);
    assert.match(text, /١٢٠٠/);
    assert.doesNotMatch(text, /[0-9]/);
    assert.ok(text.includes('شغّله الجدول الدوري كل ١٠ دقائق.'));
    await r.unmount();
  });

  it('every line is translated', () => {
    const keys = Object.keys(en.jobs).filter((k) => k.startsWith('watchdog')) as Array<keyof typeof en.jobs>;
    assert.ok(keys.length >= 14);
    for (const k of keys) {
      assert.ok(ar.jobs[k], k);
      assert.notEqual(ar.jobs[k], en.jobs[k], k);
      assert.doesNotMatch(String(ar.jobs[k]), /فيديو/);
    }
    assert.ok(en.jobs.log.stalled && ar.jobs.log.stalled);
  });

  it('the Jobs page shows it to super admins only; a read failure says so', () => {
    const page = readFileSync(join(__dirname, '..', 'src/app/(protected)/operations/jobs/page.tsx'), 'utf8');
    assert.match(page, /const superAdmin = isSuperAdmin\(\(await getAdminSession\(\)\)\?\.user\.role\)/);
    assert.match(page, /if \(superAdmin\) \{\s*watchdog = await getJobsWatchdog\(\)/);
    assert.match(page, /watchdog === null && <ErrorAlert testId="jobs-watchdog-error">/);
    assert.match(page, /watchdog && <JobsWatchdog initial=\{watchdog\.last\} \/>/);
  });
});
