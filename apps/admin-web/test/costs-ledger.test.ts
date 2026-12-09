/**
 * COSTS-ACCURACY on the Costs page: the vendor/product filter, provenance badges, "No access" notices
 * (a link to the exact credential, plain text when the admin may not open it), quotas, and the
 * related-settings links that survive the sign-in redirect (?focus= beside #anchor).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CostLedger, CostLedgerLine } from '@al-ummah/shared-types';
import { createTranslator } from '../src/i18n/translate';
import { opsFormats } from '../src/app/(protected)/operations/model';
import { LedgerSection, relatedSettingFor } from '../src/app/(protected)/costs/ledger';
import type { CostsDashboard } from '../src/lib/api/costs-types';

// The app compiles JSX with Next's runtime; under tsx shared components (fill.tsx) need React as a global
Object.assign(globalThis, { React });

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
const page = (locale: 'en' | 'ar', filter: { vendor: null | 'cloudflare' | 'deepl'; product: null | 'workers_ai' }, manage = false) =>
  render(React.createElement(LedgerSection, { d: { ledger } as CostsDashboard, t: createTranslator(locale), f: opsFormats(locale), locale, filter, access: { manage, content: true }, related: React.createElement('nav', { 'data-testid': 'related-slot' }) }));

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

  it('the related settings are the shared registry’s for the filter: product, vendor, else the budget thresholds', () => {
    assert.equal(relatedSettingFor({ vendor: 'cloudflare', product: 'workers_ai' }), 'costs-workers-ai');
    assert.equal(relatedSettingFor({ vendor: 'cloudflare', product: 'containers' }), 'costs-containers');
    assert.equal(relatedSettingFor({ vendor: 'deepl', product: null }), 'costs-deepl');
    assert.equal(relatedSettingFor({ vendor: 'cloudflare', product: 'kv' }), 'costs-thresholds');
    assert.equal(relatedSettingFor({ vendor: null, product: null }), 'costs-thresholds');
  });
});
