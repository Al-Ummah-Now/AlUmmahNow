/**
 * Costs → Settings → Rates (CostRatesForm, rates-form.ts), the Delivery projection at the
 * admin-managed rates (media/metrics.ts), and the AI spend by feature panel on Costs, en and ar.
 */
import Module from 'node:module';
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderStatic } from './support/render';
import { costRatesView, COST_RATE_KEYS, type CostRatesSetting } from '@al-ummah/shared-types';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { createTranslator } from '../src/i18n/translate';
import { opsFormats } from '../src/app/(protected)/operations/model';
import { rateNameKey, ratesByGroup, ratesFormOf, ratesInputOf, rateUnit } from '../src/app/(protected)/costs/rates-form';
import { ASSUMED, PRICES, SCALES, pricesOf, projectMonthlyCost, transcodeCost } from '../src/app/(protected)/media/metrics';
import type { CostsDashboard } from '../src/lib/api/costs-types';

(globalThis as { React?: unknown }).React = React;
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
// The server actions need a signed-in admin session; the form only calls saveCostRates on submit
stub(req.resolve('../src/lib/api/costs.ts'), { saveCostRates: async () => ({ ok: true, data: null }) });

const NOW = new Date('2026-12-08T12:00:00Z');
const setting: CostRatesSetting = {
  overrides: { workers_requests: 0.6 },
  scheduled: [{ effectiveDate: '2027-01-01', rates: { r2_class_a: 5 }, note: 'Cloudflare notice' }],
  updatedAt: '2026-12-07T10:00:00.000Z',
  updatedBy: 'u1',
  updatedByName: 'Owner',
};

const lookup = (messages: unknown, key: string) => key.split('.').reduce<unknown>((n, p) => (n && typeof n === 'object' ? (n as Record<string, unknown>)[p] : undefined), messages);

describe('rates form model', () => {
  it('every rate has a group, a unit and a name in English and Arabic', () => {
    const grouped = ratesByGroup().flatMap((g) => g.keys);
    assert.deepEqual([...grouped].sort(), [...COST_RATE_KEYS].sort());
    assert.equal(rateUnit('r2_storage_gb'), 'gbMonth');
    assert.equal(rateUnit('workers_requests'), 'million');
    assert.equal(rateUnit('images_transformations'), 'thousand');
    assert.equal(rateUnit('containers_vcpu_s'), 'vcpuSecond');
    assert.equal(rateUnit('bunny_delivery_gb_low'), 'gb');
    assert.equal(rateUnit('bunny_regions'), 'regions');
    assert.equal(rateUnit('workers_paid_base_usd'), 'month');
    for (const k of COST_RATE_KEYS) {
      for (const m of [en, ar]) {
        assert.equal(typeof lookup(m, rateNameKey(k)), 'string', `${k} name`);
        assert.equal(typeof lookup(m, `costs.rates.units.${rateUnit(k)}`), 'string', `${k} unit`);
      }
    }
  });

  it('reads the setting into rows and back into the PUT body', () => {
    const form = ratesFormOf({ setting });
    assert.deepEqual(form.overrides, { workers_requests: '0.6' });
    assert.deepEqual(form.scheduled, [{ effectiveDate: '2027-01-01', key: 'r2_class_a', value: '5', note: 'Cloudflare notice' }]);
    const out = ratesInputOf({ ...form, overrides: { ...form.overrides, kv_reads: '', r2_storage_gb: '0.02' } });
    assert.ok('value' in out);
    assert.deepEqual(out.value, { overrides: { workers_requests: 0.6, r2_storage_gb: 0.02 }, scheduled: [{ effectiveDate: '2027-01-01', rates: { r2_class_a: 5 }, note: 'Cloudflare notice' }] });
  });

  it('refuses bad prices, dates and region counts with a message key per field', () => {
    const out = ratesInputOf({ overrides: { r2_storage_gb: 'abc', bunny_regions: '2.5' }, scheduled: [{ effectiveDate: '2027-02-30', key: 'kv_reads', value: '1', note: '' }, { effectiveDate: '2027-03-01', key: 'kv_reads', value: '-1', note: '' }] });
    assert.ok('problems' in out);
    assert.deepEqual(out.problems.map((p) => [p.field, p.key]), [
      ['override:r2_storage_gb', 'costs.rates.invalidPrice'],
      ['override:bunny_regions', 'costs.rates.invalidRegions'],
      ['scheduled:0', 'costs.rates.invalidDate'],
      ['scheduled:1', 'costs.rates.invalidPrice'],
    ]);
  });
});

describe('CostRatesForm', () => {
  let CostRatesForm: typeof import('../src/app/(protected)/costs/CostRatesForm').CostRatesForm;
  let I18nProvider: typeof import('../src/i18n/I18nProvider').I18nProvider;
  let SettingsPage: typeof import('../src/components/settings').SettingsPage;
  before(async () => {
    ({ SettingsPage } = await import('../src/components/settings'));
    ({ CostRatesForm } = await import('../src/app/(protected)/costs/CostRatesForm'));
    ({ I18nProvider } = await import('../src/i18n/I18nProvider'));
  });
  const render = (locale: 'en' | 'ar', s: CostRatesSetting | null = setting) =>
    renderStatic(React.createElement(I18nProvider, { locale, theme: null, children: React.createElement(SettingsPage, { canSave: true } as never, React.createElement(CostRatesForm, { view: costRatesView(s, NOW) })) } as never) as never);

  it('lists every rate by group with built-in, effective and override, and the R2 change of 2027-03-15', () => {
    const html = render('en');
    for (const g of ['storage', 'compute', 'ai_media', 'delivery']) assert.ok(html.includes(`data-testid="costs-rates-group-${g}"`), g);
    for (const k of COST_RATE_KEYS) assert.ok(html.includes(`data-testid="costs-rate-${k}"`), k);
    assert.match(html, /data-testid="costs-rate-workers_requests" data-overridden="true"/);
    assert.match(html, /data-testid="costs-rate-workers_requests-effective">\$0\.60</);
    assert.match(html, /data-testid="costs-rate-workers_requests-default">\$0\.30</);
    assert.ok(html.includes('data-testid="costs-rate-workers_requests-reset"'));
    assert.ok(!html.includes('data-testid="costs-rate-kv_reads-reset"'));
    assert.match(html, /data-testid="costs-rates-builtin-change" data-key="r2_storage_gb" data-date="2027-03-15"/);
    assert.ok(html.includes('$0.0185'));
    assert.ok(html.includes('March 15, 2027'));
    assert.match(html, /data-testid="costs-rates-scheduled-row" data-key="r2_class_a" data-date="2027-01-01"/);
    assert.ok(html.includes('Cloudflare notice'));
    assert.ok(html.includes('Last changed by Owner'));
    assert.ok(html.includes('data-testid="page-save"'));
  });

  it('says there is nothing of the admin\'s own when nothing is scheduled', () => {
    const html = render('en', null);
    assert.ok(html.includes('data-testid="costs-rates-none"'));
    assert.ok(!html.includes('data-overridden="true"'));
  });

  it('Arabic: Arabic labels and digits, no Latin digits in prices or dates', () => {
    const html = render('ar');
    assert.ok(html.includes('أسعار المزوّدين وCloudflare'));
    assert.ok(html.includes('٠٫٠١٨٥'), 'R2 price in Arabic digits');
    assert.ok(html.includes('٢٠٢٧'), 'year in Arabic digits');
    const visible = html.replace(/<[^>]+>/g, ' ').replace(/Cloudflare|R2|D1|KV|AI|Workers|Bunny|DeepL|GB|GiB|vCPU|SQL/g, '');
    assert.ok(!/\d/.test(visible), `Latin digit in: ${visible.match(/.{0,30}\d.{0,30}/)?.[0]}`);
  });
});

describe('Delivery projection at the admin-managed rates', () => {
  const unit = { containerSecondsPerVideoMinute: ASSUMED.containerSecondsPerVideoMinute, storedGbPerVideoMinute: ASSUMED.storedGbPerVideoMinute, classAPerVideoMinute: ASSUMED.classAPerVideoMinute, classBPerViewerHour: ASSUMED.classBPerViewerHour, gbPerViewerHour: ASSUMED.gbPerViewerHour, measured: { transcode: false, storage: false, classA: false, classB: false, delivery: false } };
  it('the built-in prices are the shared rates of today', () => {
    assert.equal(PRICES.r2GbMonth, 0.015);
    assert.ok(Math.abs(PRICES.containerSecond - 0.0001114) < 1e-12);
    assert.equal(PRICES.bunnyDeliveryGbHigh, 0.01);
  });
  it('a changed rate moves the projection and the transcode cost', () => {
    const custom = pricesOf({ ...costRatesView({ overrides: { r2_storage_gb: 0.03, containers_vcpu_s: 0.00004 }, scheduled: [] }, NOW).effective });
    assert.equal(custom.r2GbMonth, 0.03);
    const base = projectMonthlyCost(SCALES[0]!, unit, null);
    const moved = projectMonthlyCost(SCALES[0]!, unit, null, custom);
    assert.ok(Math.abs(moved.r2.storage - base.r2.storage * 2) < 1e-9);
    assert.ok(moved.r2.transcode > base.r2.transcode);
    const jobs = { jobs: 1, ready: 1, failed: 0, running: 0, r2_seconds_to_playable: null, bunny_seconds_to_playable: null, video_seconds: 600, container_seconds: 450, bytes: 0 };
    assert.ok(transcodeCost(jobs, custom).usdPerVideoMinute! > transcodeCost(jobs).usdPerVideoMinute!);
  });
  it('R2 storage follows the built-in schedule', () => {
    assert.equal(pricesOf(null, new Date('2027-03-15T00:00:00Z')).r2GbMonth, 0.0185);
    assert.equal(pricesOf(null, new Date('2027-03-14T23:59:59Z')).r2GbMonth, 0.015);
  });
});

describe('AI spend by feature on Costs', () => {
  let AiSpendPanel: typeof import('../src/app/(protected)/costs/AiSpend').AiSpendPanel;
  before(async () => {
    ({ AiSpendPanel } = await import('../src/app/(protected)/costs/AiSpend'));
  });
  const d = (aiByFeature: CostsDashboard['aiByFeature']) => ({ aiByFeature }) as CostsDashboard;
  const rows = [
    { feature: 'shorts_suggest', todayUsd: 0.11, mtdUsd: 0.33, todayNeurons: 10000, mtdNeurons: 30000, mtdCalls: 6 },
    { feature: 'captions', todayUsd: 0, mtdUsd: 0.0004, todayNeurons: 0, mtdNeurons: 36, mtdCalls: 1 },
    { feature: 'something_new', todayUsd: 0, mtdUsd: 0.02, todayNeurons: 0, mtdNeurons: 1800, mtdCalls: 2 },
  ];
  const render = (locale: 'en' | 'ar', list = rows) => renderStatic(React.createElement(AiSpendPanel, { d: d(list), t: createTranslator(locale), f: opsFormats(locale), locale }) as never);

  it('names Short suggestions and the other features, en and ar; an unknown feature shows its own name', () => {
    const html = render('en');
    assert.ok(html.includes('data-testid="costs-ai-spend-shorts_suggest"'));
    assert.ok(html.includes('Short suggestions'));
    assert.ok(html.includes('Captions'));
    assert.ok(html.includes('something_new'));
    assert.ok(html.includes('$0.33'));
    assert.ok(html.includes('$0.0004'), 'a sub-cent month is not shown as $0.00');
    assert.ok(html.includes('30,000'));
    const arHtml = render('ar');
    assert.ok(arHtml.includes('اقتراحات المقاطع القصيرة'));
    assert.ok(arHtml.includes('٣٠٠٠٠'), 'Arabic digits');
  });

  it('is left out when nothing was recorded', () => {
    assert.equal(render('en', []), '');
  });
});
