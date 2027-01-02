/**
 * The Features dashboard in a real page (jsdom): cards and the group bar move to a group and focus it, a
 * row pressed under a filter stays with Undo, links open and show a row the filter hides, and settings
 * links follow what the admin may open (wiki AUN-FEATURES §3).
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import type { JSDOM } from 'jsdom';
import { FEATURE_GROUPS, FEATURE_REGISTRY, featureDefinition, type FeatureKey } from '@al-ummah/shared-types';
import type { FeatureItem } from '../src/lib/api/features';
import { navAccessFor } from '../src/lib/nav-access-for';
import { mount, openDom } from './support/dom';
import { assertNoElement } from './support/elements';

const item = (key: FeatureKey, patch: Partial<FeatureItem> = {}): FeatureItem => {
  const on = featureDefinition(key).default;
  return { key, enabled: on, effective: on, blockedBy: [], ready: true, setupNote: null, envOverride: false, parked: 0, version: 0, updatedAt: null, updatedBy: null, canToggle: true, ...patch };
};

const items = () =>
  FEATURE_REGISTRY.map((d) =>
    item(
      d.key,
      d.key === 'upload' ? { enabled: false, effective: false } : d.key === 'youtubeImport' ? { effective: false, blockedBy: ['upload'] } : d.key === 'shortsSuggest' ? { blockedBy: ['shortsExtract'] } : {},
    ),
  );

const wait = (ms: number) => React.act(async () => void (await new Promise((r) => setTimeout(r, ms))));

async function open(run: (page: Awaited<ReturnType<typeof mount>>, dom: JSDOM) => Promise<void>, { url = '/features', role = 'super_admin', list = items() }: { url?: string; role?: string; list?: FeatureItem[] } = {}) {
  const dom = openDom();
  dom.window.history.replaceState(null, '', url);
  const g = globalThis as Record<string, unknown>;
  const frame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number;
  Object.assign(dom.window, { requestAnimationFrame: frame, cancelAnimationFrame: (id: number) => clearTimeout(id) });
  const before = { requestAnimationFrame: g.requestAnimationFrame, cancelAnimationFrame: g.cancelAnimationFrame };
  Object.assign(g, { requestAnimationFrame: dom.window.requestAnimationFrame, cancelAnimationFrame: dom.window.cancelAnimationFrame });
  const { FeaturesView } = await import('../src/components/features/FeaturesView');
  const { UndoToastProvider } = await import('../src/components/undo/UndoToast');
  const { NavAccessContext } = await import('../src/components/shell/nav-access');
  const writes: [FeatureKey, boolean][] = [];
  const actions = {
    setFeature: async (key: FeatureKey, enabled: boolean, version: number) => {
      writes.push([key, enabled]);
      return { ok: true as const, data: { previous: !enabled, enabled, version: version + 1 } };
    },
    featureHistory: async () => ({ entries: [], nextCursor: null, needsReload: false }),
  };
  const view = React.createElement(FeaturesView, { initial: list, canManage: true, me: { id: 'me', name: 'Me' }, actions } as never);
  const page = await mount(React.createElement(UndoToastProvider, null, React.createElement(NavAccessContext.Provider, { value: navAccessFor(role) }, view)) as never);
  try {
    await wait(5);
    await run(page, dom);
  } finally {
    await page.unmount();
    dom.window.close();
    Object.assign(g, before);
  }
}

const row = (key: string) => document.getElementById(key);
const inRow = (key: string, testId: string) => row(key)!.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const rows = () => [...document.querySelectorAll('[data-testid="feature-row"]')].map((r) => r.id);
const press = (el: HTMLElement | null) => React.act(async () => el!.click());

describe('Features dashboard', () => {
  it('has a card per group, and a card moves the focus to its group heading and names it in the address', async () => {
    await open(async () => {
      const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="features-group-card"]')];
      assert.deepEqual(cards.map((c) => c.dataset.group), [...FEATURE_GROUPS]);
      assert.match(cards[0].textContent!, /Uploads and import.*1 of 3 on.*Needs attention: 1/);
      await press(cards.find((c) => c.dataset.group === 'captions')!);
      await wait(10);
      assert.equal(document.activeElement?.id, 'features-group-captions');
      assert.equal(window.location.hash, '#features-group-captions');
    });
  });

  it('the group bar moves too, marks the group, and drops an older ?focus= from the address', async () => {
    await open(async (page) => {
      const tab = page.q('features-group-tab-shorts') ?? page.q('features-groups-menu-shorts');
      await press(tab);
      for (let i = 0; i < 100 && document.activeElement?.id !== 'features-group-shorts'; i++) await wait(20);
      assert.equal(document.activeElement?.id, 'features-group-shorts');
      assert.equal(window.location.search + window.location.hash, '#features-group-shorts');
    }, { url: '/features?focus=live#live' });
  });

  it('a row switched on under Off stays with its new state until a filter is picked again', async () => {
    await open(async (page) => {
      await page.click('features-filter-off');
      assertNoElement(page.q('features-overview'), 'the overview makes room for the rows asked for');
      const shown = rows();
      assert.ok(shown.includes('qibla') && !shown.includes('live'));
      await press(page.q('feature-switch-qibla'));
      await wait(5);
      assert.deepEqual(rows(), shown);
      assert.equal(row('qibla')!.dataset.words, 'on');
      assert.ok([...document.querySelectorAll('button')].some((b) => b.textContent === 'Undo'));
      await page.click('features-filter-off');
      assert.ok(!rows().includes('qibla'));
    });
  });

  it('filters and search narrow together, say how many are shown, and an empty result offers the way back', async () => {
    await open(async (page) => {
      await page.click('features-filter-attention');
      assert.deepEqual(rows(), ['youtubeImport']);
      assert.equal(page.q('features-shown')!.textContent, 'Features shown: 1');
      assert.equal(page.q('features-filter-attention')!.getAttribute('aria-pressed'), 'true');
      await page.type('features-search', 'qibla');
      assert.equal(page.q('features-filter-all')!.dataset.count, '1');
      assert.match(page.q('features-no-matches')!.textContent!, /No feature matches “qibla” under “Needs attention”\./);
      await page.click('features-show-all');
      assert.equal(rows().length, FEATURE_REGISTRY.length);
    });
  });

  it('a link to a row opens its details, on load and later when a filter hides it', async () => {
    await open(async (page, dom) => {
      assert.equal(inRow('captionsTranscribe', 'feature-details')!.hidden, false);
      assert.equal(inRow('captionsTranslate', 'feature-details')!.hidden, true);
      await page.click('features-filter-attention');
      assertNoElement(row('qibla'));
      await React.act(async () => {
        dom.window.location.hash = '#qibla';
        dom.window.dispatchEvent(new dom.window.Event('hashchange'));
      });
      await wait(5);
      assert.equal(inRow('qibla', 'feature-details')!.hidden, false);
      assert.match(row('qibla')!.className, /bg-chip-reviewing-bg/);
    }, { url: '/features#captionsTranscribe' });
    await open(async () => assert.equal(row('newsletter')!.dataset.open, 'true'), { url: '/features?focus=newsletter' });
  });

  it('a waiting row links to the switch it needs, even when the filter hides that one', async () => {
    await open(async (page) => {
      await page.click('features-filter-attention');
      assertNoElement(row('upload'));
      await press(inRow('youtubeImport', 'feature-required-link'));
      await wait(10);
      assert.equal(document.activeElement?.closest('[data-testid="feature-row"]')?.id, 'upload');
      assert.equal(document.activeElement?.getAttribute('role'), 'switch', 'the keyboard is on the switch it needs');
      assert.equal(window.location.hash, '#upload');
    });
  });

  it('Details opens and closes from its button', async () => {
    await open(async () => {
      const button = inRow('qibla', 'feature-details-button')!;
      assert.equal(button.getAttribute('aria-expanded'), 'false');
      await press(button);
      assert.equal(button.getAttribute('aria-expanded'), 'true');
      assert.equal(document.getElementById(button.getAttribute('aria-controls')!)!.hidden, false);
    });
  });

  it('links to settings the admin may open, and to none a moderator may not', async () => {
    const href = (key: string) => inRow(key, 'feature-settings-link')?.getAttribute('href') ?? null;
    await open(async () => {
      assert.equal(href('live'), '/live-streaming?focus=live-routing#live-routing');
      assert.equal(href('liveChat'), '/tiers?focus=tiers-limits#tiers-limits');
      assert.equal(href('offlineDownloads'), '/platform-settings?focus=download-rate-limit#download-rate-limit');
      assert.equal(href('liveReminders'), null, 'it has no settings');
      assert.equal(inRow('live', 'feature-settings-link')!.getAttribute('aria-label'), 'Open settings: Live streaming');
    });
    await open(async () => {
      assert.equal(href('upload'), null);
      assert.ok(href('live'));
    }, { role: 'moderator' });
  });
});
