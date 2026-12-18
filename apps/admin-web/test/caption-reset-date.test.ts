/**
 * Caption-minutes reset date (#2243): months reset on the 1st in UTC
 * (`YYYY-MM-01T00:00:00.000Z`). Under a negative-offset timezone such as
 * America/New_York, formatting in the viewer's timezone shows Dec 31 instead
 * of Jan 1; `CaptionGrantControls` formats `resetsAt` in UTC in en and ar
 * (with Eastern Arabic digits).
 */
process.env.TZ = 'America/New_York';

import './support/next-navigation-stub';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { captionUsageFrom, type CaptionMinuteGrant } from '@al-ummah/shared-types';

/** The text a reader sees: without the closed tooltip bubbles (a date's UTC time sits in one beside it). */
const shownText = (el: Element | null | undefined) => {
  const copy = el?.cloneNode(true) as Element | undefined;
  copy?.querySelectorAll('[popover]').forEach((pop) => pop.remove());
  return copy?.textContent;
};

(globalThis as unknown as { React: unknown }).React = React;

const noop = async () => ({ ok: true as const, data: null });

describe('caption-minutes reset date in negative-offset timezones (#2243)', () => {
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

  it('LocalTime defaults to the viewer zone (Dec 31 in NY) unless `utc` is set (Jan 1 UTC)', async () => {
    const { LocalTime } = await import('../src/components/LocalTime');
    assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, 'America/New_York');

    const localOnly = await mount(
      'en',
      React.createElement(LocalTime, { value: '2027-01-01T00:00:00.000Z', testId: 'local-only' }),
    );
    assert.equal(localOnly.container.querySelector('[data-testid="local-only"]')?.textContent, 'Dec\u00A031,\u00A02026');
    await localOnly.unmount();

    const utcFixed = await mount(
      'en',
      React.createElement(LocalTime, { value: '2027-01-01T00:00:00.000Z', utc: true, testId: 'utc-fixed' }),
    );
    assert.equal(utcFixed.container.querySelector('[data-testid="utc-fixed"]')?.textContent, 'Jan\u00A01,\u00A02027');
    await utcFixed.unmount();
  });

  it('CaptionGrantControls shows Jan 1 in English and ١ يناير with Arabic digits in Arabic under America/New_York', async () => {
    const { CaptionGrantControls } = await import('../src/components/creators/CaptionGrantControls');
    const usage = captionUsageFrom({
      period: '2026-12',
      unlimited: false,
      via: 'tier',
      tierMinutes: 60,
      monthGranted: 0,
      monthUsed: 12,
      packsRemaining: 0,
    });
    assert.equal(usage.resetsAt, '2027-01-01T00:00:00.000Z');

    const enMount = await mount(
      'en',
      React.createElement(CaptionGrantControls, { userId: 'u1', usage, grants: [], ledger: [], canManage: false, grant: noop, revoke: noop }),
    );
    const enReset = enMount.container.querySelector('[data-testid="caption-minutes-resets"]')?.textContent;
    const enLine = shownText(enMount.container.querySelector('[data-testid="caption-minutes-month-line"]'));
    assert.equal(enReset, 'Jan\u00A01,\u00A02027');
    assert.match(enLine ?? '', /This month: 12 of 60 used\. Resets Jan\s1,\s2027\./);
    await enMount.unmount();

    const arMount = await mount(
      'ar',
      React.createElement(CaptionGrantControls, { userId: 'u1', usage, grants: [], ledger: [], canManage: false, grant: noop, revoke: noop }),
    );
    const arReset = arMount.container.querySelector('[data-testid="caption-minutes-resets"]')?.textContent;
    const arLine = shownText(arMount.container.querySelector('[data-testid="caption-minutes-month-line"]'));
    assert.equal(arReset, '١\u00A0يناير\u00A0٢٠٢٧');
    assert.match(arLine ?? '', /استُخدم ١٢ من ٦٠\. يتجدد في ١\sيناير\s٢٠٢٧\./);
    assert.doesNotMatch(arReset ?? '', /[0-9]/);
    await arMount.unmount();
  });

  it('CaptionGrantControls formats grant period as localized month + year in en and ar (Arabic digits)', async () => {
    const { CaptionGrantControls } = await import('../src/components/creators/CaptionGrantControls');
    const { formatMonth } = await import('../src/i18n/translate');
    assert.equal(formatMonth('2026-12', 'en'), 'December 2026');
    assert.equal(formatMonth('2026-12', 'ar'), 'ديسمبر ٢٠٢٦');
    assert.doesNotMatch(formatMonth('2026-12', 'ar'), /[0-9]/);

    const usage = captionUsageFrom({
      period: '2026-12',
      unlimited: false,
      via: 'tier',
      tierMinutes: 60,
      monthGranted: 30,
      monthUsed: 12,
      packsRemaining: 0,
    });
    const grants: CaptionMinuteGrant[] = [
      {
        id: 'gr_1',
        userId: 'u1',
        minutes: 30,
        scope: 'month',
        period: '2026-12',
        used: 0,
        reason: 'Live series week',
        createdBy: 'usr_admin_01',
        createdAt: '2026-12-01T10:00:00.000Z',
        revokedAt: null,
        revokedBy: null,
        revokeReason: null,
      },
    ];

    const enMount = await mount(
      'en',
      React.createElement(CaptionGrantControls, { userId: 'u1', usage, grants, ledger: [], canManage: false, grant: noop, revoke: noop }),
    );
    const enGrantText = enMount.container.querySelector('[data-testid="caption-grant"]')?.textContent ?? '';
    assert.match(enGrantText, /30 minutes for December 2026/);
    assert.doesNotMatch(enGrantText, /2026-12/);
    await enMount.unmount();

    const arMount = await mount(
      'ar',
      React.createElement(CaptionGrantControls, { userId: 'u1', usage, grants, ledger: [], canManage: false, grant: noop, revoke: noop }),
    );
    const arGrantLine = arMount.container.querySelector('[data-testid="caption-grant"] > span')?.textContent ?? '';
    assert.match(arGrantLine, /٣٠ دقيقة لشهر ديسمبر ٢٠٢٦/);
    assert.doesNotMatch(arGrantLine, /[0-9]/);
    await arMount.unmount();
  });
});
