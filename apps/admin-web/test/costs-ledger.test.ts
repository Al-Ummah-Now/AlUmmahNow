/**
 * COSTS-ACCURACY on the Costs page: the vendor/product filter, provenance badges, "No access" notices
 * (a link to the exact credential, plain text when the admin may not open it), quotas, and the
 * related-settings links that survive the sign-in redirect (?focus= beside #anchor).
 */
import Module from 'node:module';
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CostJobProgress, CostLedger, CostLedgerLine } from '@al-ummah/shared-types';
import { createTranslator } from '../src/i18n/translate';
import { opsFormats } from '../src/app/(protected)/operations/model';
import type { CostsDashboard } from '../src/lib/api/costs-types';

// The app compiles JSX with Next's runtime; under tsx shared components (fill.tsx) need React as a global
Object.assign(globalThis, { React });
// Read again now (a client component) uses the router and the server actions: stubbed, nothing is called while rendering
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
  usePathname: () => '/costs',
  useSearchParams: () => new URLSearchParams(),
});
stub(req.resolve('../src/lib/api/costs.ts'), { getCostJobs: async () => ({ ok: true, data: [] }), runCostJob: async () => ({ ok: true, data: null }), readCostDaysAgain: async () => ({ ok: true, data: null }) });

let LedgerSection: typeof import('../src/app/(protected)/costs/ledger').LedgerSection;
let relatedSettingFor: typeof import('../src/app/(protected)/costs/ledger').relatedSettingFor;
let I18nProvider: typeof import('../src/i18n/I18nProvider').I18nProvider;
let HelpTips: typeof import('../src/components/help/HelpTips').HelpTips;
let tipsFor: typeof import('../src/lib/help/content').tipsFor;
before(async () => {
  ({ LedgerSection, relatedSettingFor } = await import('../src/app/(protected)/costs/ledger'));
  ({ I18nProvider } = await import('../src/i18n/I18nProvider'));
  ({ HelpTips } = await import('../src/components/help/HelpTips'));
  ({ tipsFor } = await import('../src/lib/help/content'));
});

const days = ['2026-12-01', '2026-12-02'];
const line = (id: CostLedgerLine['id'], vendor: CostLedgerLine['vendor'], extra: Partial<CostLedgerLine> = {}): CostLedgerLine => ({
  id,
  vendor,
  mtd: 1.5,
  today: 0.5,
  projected: 20,
  provenance: 'measured',
  todayProvenance: 'measured',
  days: days.map((day, i) => ({ day, usd: i ? 0.5 : 1, provenance: i ? 'measured' : 'final', complete: !i })),
  meters: [],
  access: [],
  source: 'cf_graphql',
  ...extra,
});

const ledger: CostLedger = {
  month: '2026-12',
  today: '2026-12-02',
  lines: [
    line('workers', 'cloudflare', {
      provenance: 'no_access',
      access: [{ reason: 'no_token', credential: 'cloudflare_old', permission: null, days: ['2026-12-01'], accountId: '0e4b6e7f9faf280c3c9bf95995edc64f', at: '2026-12-01T23:00:00Z' }],
      meters: [{ key: 'workers_requests', unit: 'count', used: 18_000_000, included: 10_000_000, period: 'month', remaining: 0, overage: 8_000_000, provenance: 'measured' }],
    }),
    line('workers_ai', 'cloudflare', {
      source: 'cf_ai_graphql',
      estimateMtd: 0.44,
      meters: [{ key: 'workers_ai_neurons', unit: 'neurons', used: 60_000, included: 10_000, period: 'day', remaining: 0, overage: 40_000, today: { used: 30_000, included: 10_000, remaining: 0, overage: 20_000 }, provenance: 'final', account: true }],
    }),
    line('deepl', 'deepl', { provenance: 'estimate', todayProvenance: 'estimate', source: 'deepl_estimate', meters: [{ key: 'deepl_chars', unit: 'chars', used: 40_000, included: null, period: 'month', remaining: null, overage: 0, provenance: 'estimate' }] }),
    line('bunny', 'bunny', { source: 'bunny_billing' }),
    line('containers', 'cloudflare', { source: 'cf_containers_graphql', perUse: { uploads: 1200, mediaHours: 310.4, perUpload: 0.087, perMediaHour: 0.19 } }),
    line('plan', 'cloudflare', { access: [{ reason: 'missing_permission', credential: 'cloudflare', permission: 'billing', days: [], accountId: null, at: '2026-12-06T06:07:00Z' }] }),
  ],
  plans: {
    workers_paid: { on: null, source: 'unknown', by: null, byName: null, at: null },
    r2_paid: { on: null, source: 'unknown', by: null, byName: null, at: null },
    detectedAccess: 'no_billing_read',
    ratePlans: [],
  },
  bursts: [{ day: '2026-12-01', usd: 104.2, usualUsd: 3.4, lines: ['containers', 'workers_ai'], imports: 876 }],
};

/** The text a reader sees: outside tags, and not inside <time> (LocalTime rewrites it in the browser). A scan, not a regex strip. */
function visibleText(html: string): string {
  let out = '';
  let inTag = false;
  let tag = '';
  let inTime = 0;
  for (const ch of html) {
    if (inTag) {
      if (ch === '>') {
        inTag = false;
        if (/^time[\s>]?/.test(tag) || tag === 'time') inTime++;
        else if (tag === '/time') inTime = Math.max(0, inTime - 1);
      } else tag += ch;
    } else if (ch === '<') {
      inTag = true;
      tag = '';
    } else if (!inTime) out += ch;
  }
  return out;
}

const render = (el: React.ReactElement) => renderToStaticMarkup(el as never);
const page = (locale: 'en' | 'ar', filter: { vendor: null | 'cloudflare' | 'deepl' | 'containers'; product: null | 'workers_ai' | 'containers' }, manage = false, d: Partial<CostsDashboard> = {}) =>
  render(
    React.createElement(
      I18nProvider,
      { locale, theme: null } as never,
      React.createElement(
        HelpTips,
        { tips: tipsFor(locale, 'costs-collection') } as never,
        React.createElement(LedgerSection, { d: { ledger, ...d } as CostsDashboard, t: createTranslator(locale), f: opsFormats(locale), locale, filter: filter as never, access: { manage, content: true }, related: React.createElement('nav', { 'data-testid': 'related-slot' }) }),
      ),
    ),
  );

describe('Costs ledger section', () => {
  for (const locale of ['en', 'ar'] as const) {
    it(`shows every line with its badge, the filter and a plain-text No access notice for an admin (${locale})`, () => {
      const html = page(locale, { vendor: null, product: null });
      assert.match(html, /data-testid="costs-filter-all"[^>]*aria-current="page"|aria-current="page"[^>]*data-testid="costs-filter-all"/);
      for (const id of ['workers', 'workers_ai', 'deepl', 'bunny']) assert.ok(html.includes(`costs-line-${id}-row`), id);
      assert.ok(html.includes('data-provenance="no_access"'));
      assert.ok(html.includes('data-testid="costs-access-cloudflare_old"'));
      // Not a super admin: the credential is named as text, never a dead link
      assert.ok(html.includes('costs-access-cloudflare_old-text'));
      assert.ok(!html.includes('costs-access-cloudflare_old-link'));
      // Plans: unknown because the token lacks Billing Read, said plainly
      assert.ok(html.includes('data-testid="costs-plan-workers_paid"'));
      assert.ok(html.includes('data-source="unknown"'));
      // Arabic amounts and counts in Arabic digits (LocalTime's <time> is rewritten in the browser; R2 and the account id are names)
      if (locale === 'ar') assert.ok(!/[0-9]/.test(visibleText(html).replace(/R2|0e4b6e7f…edc64f/g, '')), 'Arabic text uses Arabic digits');
    });
  }

  it('the projection names its one-time burst and the imports behind it; Containers says its cost per upload; a missing permission is named on its token', () => {
    const html = page('en', { vendor: null, product: null });
    assert.match(html, /data-testid="costs-burst-2026-12-01"[^>]*data-imports="876"/);
    assert.ok(html.includes('Leaves out a\u00a0one-time burst'));
    assert.ok(html.includes('bulk imported that day'));
    assert.ok(html.includes('data-testid="costs-line-containers-per-use"'));
    assert.ok(html.includes('Per upload $0.09, per hour of media $0.19'));
    assert.ok(html.includes('No access: <bdi>Billing Read</bdi> missing on the <bdi>Cloudflare token</bdi>'));
    // Filtered to DeepL: no burst of other lines is said
    assert.ok(!page('en', { vendor: 'deepl', product: null }).includes('costs-burst-'));
    // Arabic: the burst in Arabic digits and «مرئيات», never «فيديو»
    const ar = page('ar', { vendor: null, product: null });
    assert.ok(ar.includes('costs-burst-2026-12-01'));
    assert.ok(!ar.includes('فيديو'));
  });

  it('a super admin gets the link to the exact credential, with ?focus= so it survives sign-in', () => {
    const html = page('en', { vendor: null, product: null }, true);
    assert.ok(html.includes('href="/costs/connections?focus=connection-cloudflare_old#connection-cloudflare_old"'));
  });

  it('the filter keeps one product: totals, lines and quotas follow it; the related settings are its own', () => {
    const html = page('en', { vendor: 'cloudflare', product: 'workers_ai' });
    assert.ok(html.includes('data-product="workers_ai"'));
    assert.ok(html.includes('costs-line-workers_ai-row'));
    assert.ok(!html.includes('costs-line-workers-row'));
    assert.ok(!html.includes('costs-access-cloudflare_old'));
    assert.ok(html.includes('data-testid="costs-quota-workers_ai_neurons"'));
    assert.ok(html.includes('data-period="day"'));
    assert.ok(html.includes('Estimate was'));
    assert.ok(html.includes('data-testid="related-slot"'));
    // Not shown with a product filter: the plans card (plan is its own product)
    assert.ok(!html.includes('data-testid="costs-plans"'));
  });

  // The owner's 2026-12-09 screenshot: every Containers card said "No access" for Dec 1 – 4 the old token could not read
  const DEC = ['01', '02', '03', '04', '05', '06', '07', '08'].map((d) => `2026-12-${d}`);
  const containersMeters = (['containers_vcpu_s', 'containers_memory_gib_s', 'containers_disk_gb_s', 'containers_egress_other_gb'] as const).map((key) => ({ key, unit: 'count' as const, used: 900_000, included: 22_500, period: 'month' as const, remaining: 0, overage: 877_500, provenance: 'no_access' as const }));
  const containersLedger = (access: CostLedgerLine['access']): CostLedger => ({
    ...ledger,
    today: '2026-12-08',
    lines: [
      line('containers', 'cloudflare', {
        source: 'cf_containers_graphql',
        provenance: 'no_access',
        days: DEC.map((day, i) => ({ day, usd: i < 4 ? 0 : 2, provenance: i < 4 ? 'no_access' : i === 7 ? 'measured' : 'final', complete: i < 7 })),
        meters: containersMeters,
        access,
      }),
    ],
  });
  const noToken = { reason: 'no_token' as const, credential: 'cloudflare_old' as const, permission: null, days: DEC.slice(0, 4), accountId: '1111111111111111aaaaaaaaaaaaaaaa', at: '2026-12-05T01:00:00Z' };
  const containers = (locale: 'en' | 'ar', access: CostLedgerLine['access'], manage = false, jobs: CostJobProgress[] = []) =>
    page(locale, { vendor: 'cloudflare', product: 'containers' }, manage, { ledger: containersLedger(access), jobs });

  for (const locale of ['en', 'ar'] as const) {
    it(`a Containers card says which days are missing, in one place under its name, and marks its figures partial (${locale})`, () => {
      const html = containers(locale, [noToken], true);
      for (const m of containersMeters) {
        const card = html.slice(html.indexOf(`data-testid="costs-quota-${m.key}"`));
        const one = card.slice(0, card.indexOf('</li>', card.indexOf(`costs-quota-${m.key}-why`)));
        // The badge row sits right after the name, the same on every card
        assert.match(one, new RegExp(`</bdi></p><div class="mt-1 min-w-0" data-testid="costs-quota-${m.key}-badge">`));
        assert.match(one, /data-not-read="4"/);
        assert.ok(!visibleText(one).includes(locale === 'en' ? 'No access' : 'لا وصول'), 'not "No access" over figures that are there');
        assert.ok(one.includes(`costs-quota-${m.key}-partial`));
        // The "?" tooltip (keyboard and touch: a button), the why and Read again now for a super admin
        assert.ok(one.includes('aria-haspopup') || one.includes('aria-expanded'), 'a help tip button');
        assert.ok(one.includes(`costs-quota-${m.key}-why-cloudflare_old-button`));
      }
      // The totals say the same, in the same place under their label
      for (const tile of ['mtd', 'projected']) assert.match(html, new RegExp(`data-testid="costs-ledger-${tile}-badge"><span[^>]*><span[^>]*data-not-read="4"`));
      const text = visibleText(html);
      if (locale === 'en') {
        assert.ok(text.includes('4 days not read (Dec 1 – 4)'), text.slice(0, 400));
        assert.ok(text.includes('Counts only the days read'));
        assert.ok(text.includes('Read again now'));
      } else {
        assert.ok(text.includes('٤ أيام لم تُقرأ (١–٤ ديسمبر)'));
        assert.ok(text.includes('يحسب الأيام المقروءة فقط'));
        assert.ok(text.includes('أعِد القراءة الآن'));
        // Product names (D1, R2) and the account id stay as they are
        const latin = text.replace(/11111111…aaaaaa|D1|R2/g, '').match(/.{0,30}[0-9].{0,30}/g);
        assert.equal(latin, null, `Arabic digits only: ${latin}`);
      }
    });
  }

  it('the No access notice says the token is set and the days are being read again, never "none is set" (en, ar)', () => {
    const reading = { ...noToken, readingAgainSince: '2026-12-09T08:00:00Z' };
    const en = containers('en', [reading], true);
    assert.match(en, /data-testid="costs-access-cloudflare_old"[^>]*data-reading="true"|data-reading="true"[^>]*data-testid="costs-access-cloudflare_old"/);
    assert.ok(!en.includes('role="alert"'), 'not an alert: nothing to fix');
    const text = visibleText(en);
    assert.ok(text.includes('was set') && text.includes('reading these days again now'), text);
    assert.ok(!text.toLowerCase().includes('none is set'));
    assert.ok(!en.includes('costs-access-cloudflare_old-link'), 'no fix link');
    assert.ok(en.includes('costs-access-cloudflare_old-reread-button'));
    // The card's why says the same
    assert.ok(text.includes('reading them again now'));
    const ar = visibleText(containers('ar', [reading]));
    assert.ok(ar.includes('تُقرأ هذه الأيام من جديد الآن'));
    assert.ok(!ar.includes('لم يُضبط'));
  });

  it('days not read that are not one run are named apart, never one span over the days that were read', () => {
    const gaps = containersLedger([{ ...noToken, days: ['2026-12-01', '2026-12-02', '2026-12-04'] }]);
    const line0 = gaps.lines[0]!;
    const days = line0.days.map((d) => (d.day === '2026-12-03' ? { ...d, provenance: 'final' as const, usd: 1 } : d));
    const html = page('en', { vendor: 'cloudflare', product: 'containers' }, true, { ledger: { ...gaps, lines: [{ ...line0, days }] } });
    const text = visibleText(html);
    assert.ok(text.includes('3 days not read (Dec 1 – 2, Dec 4)'), text.slice(0, 600));
    assert.ok(text.includes('Counts only the days read: Dec 1 – 2, Dec 4 not in it yet.'));
    assert.ok(!text.includes('Dec 1 – 4'));
    // The No access notice names them the same way, never "Dec 1 to Dec 4"
    const notice = visibleText(html.slice(html.indexOf('data-testid="costs-access-cloudflare_old"')));
    assert.ok(notice.includes('Dec 1 – 2, Dec 4, 3 days'), notice.slice(0, 400));
    assert.ok(!text.includes('Dec 1 to Dec 4'));
    const ar = visibleText(page('ar', { vendor: 'cloudflare', product: 'containers' }, true, { ledger: { ...gaps, lines: [{ ...line0, days }] } }));
    // The count keeps its number and noun together (a no-break space)
    assert.ok(ar.includes('١–٢ ديسمبر، ٤ ديسمبر، ٣\u00a0أيام'), ar.slice(0, 600));
    assert.ok(!ar.includes('من ١ ديسمبر إلى ٤ ديسمبر'));
  });

  it('once the days are read the badge, the partial note and the notice are gone', () => {
    const read: CostLedger = { ...containersLedger([]), lines: [{ ...containersLedger([]).lines[0]!, provenance: 'final', days: DEC.map((day) => ({ day, usd: 2, provenance: 'final', complete: true })), meters: containersMeters.map((m) => ({ ...m, provenance: 'final' as const })) }] };
    const html = page('en', { vendor: 'cloudflare', product: 'containers' }, true, { ledger: read });
    assert.ok(!html.includes('data-not-read'));
    assert.ok(!html.includes('-partial"'));
    assert.ok(!html.includes('costs-access-cloudflare_old'));
  });

  it('a figure with no day read at all keeps "No access"; an admin sees the progress without the button', () => {
    const none: CostLedger = { ...containersLedger([noToken]), lines: [{ ...containersLedger([noToken]).lines[0]!, days: DEC.slice(0, 4).map((day) => ({ day, usd: 0, provenance: 'no_access', complete: true })) }] };
    const html = page('en', { vendor: 'cloudflare', product: 'containers' }, false, { ledger: none });
    assert.ok(!html.includes('data-not-read'));
    assert.ok(html.includes('data-provenance="no_access"'));
    // Live: moved moments ago (a run idle past COST_JOB_STALE_MS is not waited on)
    const at = new Date(Date.now() - 20_000).toISOString();
    const run: CostJobProgress = { id: 'run-containers-1', job: 'containers', day: '2026-12-08', credential: 'cloudflare_old', origin: 'read_again', status: 'running', step: 'earlier', done: 2, total: 5, rangeFrom: '2026-12-01', rangeTo: '2026-12-08', attempts: 1, detail: null, unread: 0, queuedAt: at, startedAt: at, finishedAt: null, updatedAt: at };
    const admin = containers('en', [noToken], false, [run]);
    assert.ok(!admin.includes('costs-access-cloudflare_old-reread-button'));
    assert.match(admin, /data-testid="costs-access-cloudflare_old-reread-run-containers"[^>]*data-status="running"/);
    assert.ok(visibleText(admin).includes('2 of 5 days done'));
    // A super admin's button is disabled while that run is under way
    assert.match(containers('en', [noToken], true, [run]), /<button[^>]*disabled=""[^>]*data-testid="costs-access-cloudflare_old-reread-button"/);
  });

  it('the related settings are the shared registry’s for the filter: product, vendor, else the budget thresholds', () => {
    assert.equal(relatedSettingFor({ vendor: 'cloudflare', product: 'workers_ai' }), 'costs-workers-ai');
    assert.equal(relatedSettingFor({ vendor: 'cloudflare', product: 'containers' }), 'costs-containers');
    assert.equal(relatedSettingFor({ vendor: 'deepl', product: null }), 'costs-deepl');
    assert.equal(relatedSettingFor({ vendor: 'cloudflare', product: 'kv' }), 'costs-thresholds');
    assert.equal(relatedSettingFor({ vendor: null, product: null }), 'costs-thresholds');
  });
});
