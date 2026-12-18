/**
 * Comp "until" dates (#2243 follow-up): `compUntil('2027-01-01')` stores
 * `2027-01-01T23:59:59.000Z`. East of UTC (e.g. `Asia/Dubai`, UTC+4), formatting
 * that instant in the viewer's timezone shifts it to `Jan 2, 2027`.
 * Manual comps (`provider === 'manual'`) must show the UTC calendar date in
 * SubscriptionsPanel, UserBillingPanel, and CompForm, while leaving Stripe's
 * `currentPeriodEnd` / `accessUntil` instants in the viewer's local timezone.
 */
process.env.TZ = 'Asia/Dubai';

import './support/next-navigation-stub';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import type { AdminBillingSubscriptionRow } from '@al-ummah/shared-types';

(globalThis as unknown as { React: unknown }).React = React;

function subRow(over: Partial<AdminBillingSubscriptionRow> = {}): AdminBillingSubscriptionRow {
  return {
    id: 'bsub_comp',
    userId: 'usr_1',
    displayName: 'Yusuf Al-Haddad',
    userName: null,
    avatarUrl: null,
    tierId: 'scholar',
    tierName: 'Scholar',
    provider: 'manual',
    mode: 'live',
    providerRef: null,
    status: 'active',
    period: null,
    currency: null,
    amount: null,
    currentPeriodEnd: '2027-01-01T23:59:59.000Z',
    cancelAtPeriodEnd: false,
    accessUntil: '2027-01-01T23:59:59.000Z',
    compBy: 'usr_admin_01',
    compReason: 'Scholar comp',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    endedAt: null,
    ...over,
  };
}

describe('comp-until dates in positive-offset timezones (Asia/Dubai)', () => {
  let dom: JSDOM;
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
  });
  after(() => dom.window.close());

  async function mount(locale: 'en' | 'ar', node: React.ReactElement) {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('../src/i18n/I18nProvider');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () =>
      root.render(React.createElement(I18nProvider as unknown as React.FC<{ locale: string; theme: string | null; children?: React.ReactNode }>, { locale, theme: null }, node)),
    );
    return {
      container,
      unmount: () => React.act(async () => root.unmount()),
    };
  }

  it('compUntil + formatDate shifts to Jan 2 in Dubai locally, and stays Jan 1 when formatted in UTC', async () => {
    const { compUntil } = await import('../src/lib/payments');
    const { formatDate } = await import('../src/i18n/translate');
    assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, 'Asia/Dubai');

    const end = compUntil('2027-01-01', new Date('2026-12-01T00:00:00.000Z'))!;
    assert.equal(end, '2027-01-01T23:59:59.000Z');
    assert.equal(formatDate(end, 'en', false), 'Jan 2, 2027');
    assert.equal(formatDate(end, 'en', false, 'UTC'), 'Jan 1, 2027');
    assert.equal(formatDate(end, 'ar', false, 'UTC'), '١ يناير ٢٠٢٧');
  });

  it('SubscriptionsPanel shows Jan 1 (UTC) for manual comps and leaves Stripe currentPeriodEnd in Dubai time', async () => {
    const { SubscriptionsPanel } = await import('../src/components/payments/SubscriptionsPanel');
    const tiers = [{ id: 'scholar', name: 'Scholar', nameAr: 'عالِم', unlimited: false, requestable: false, sortOrder: 1 }];
    const items = [
      subRow({ id: 'bsub_manual', provider: 'manual', accessUntil: '2027-01-01T23:59:59.000Z', currentPeriodEnd: '2027-01-01T23:59:59.000Z' }),
      subRow({ id: 'bsub_paid_active', provider: 'paygood', accessUntil: null, currentPeriodEnd: '2027-01-01T23:59:59.000Z', period: 'month', currency: 'USD', amount: 999 }),
      subRow({ id: 'bsub_paid_canceled', provider: 'paygood', status: 'canceled', cancelAtPeriodEnd: true, accessUntil: '2027-01-01T23:59:59.000Z', currentPeriodEnd: '2027-01-01T23:59:59.000Z', period: 'month', currency: 'USD', amount: 999 }),
    ];

    const enMount = await mount(
      'en',
      React.createElement(SubscriptionsPanel, {
        initial: { items, next: null },
        initialFilter: 'all',
        tiers,
        canManage: false,
      }),
    );
    const manualRow = enMount.container.querySelector('[data-subscription-id="bsub_manual"]')?.textContent ?? '';
    const paidActiveRow = enMount.container.querySelector('[data-subscription-id="bsub_paid_active"]')?.textContent ?? '';
    const paidCanceledRow = enMount.container.querySelector('[data-subscription-id="bsub_paid_canceled"]')?.textContent ?? '';
    assert.match(manualRow, /Tier held until Jan\s1,\s2027/);
    assert.match(paidActiveRow, /Jan\s2,\s2027/);
    assert.match(paidCanceledRow, /Tier held until Jan\s2,\s2027/);
    await enMount.unmount();

    const arMount = await mount(
      'ar',
      React.createElement(SubscriptionsPanel, {
        initial: { items: [items[0]!], next: null },
        initialFilter: 'all',
        tiers,
        canManage: false,
      }),
    );
    const arManualRow = arMount.container.querySelector('[data-subscription-id="bsub_manual"]')?.textContent ?? '';
    assert.match(arManualRow, /الفئة باقية حتى ١\sيناير\s٢٠٢٧/);
    await arMount.unmount();
  });
});
