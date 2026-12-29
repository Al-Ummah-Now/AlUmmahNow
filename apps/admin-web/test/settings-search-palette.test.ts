/**
 * The search box with settings in it (AUN-960): the index is read when the search first opens and not before, results
 * say where each setting is, the keyboard opens one, and the same setting twice in a row asks the page to go there
 * again. The route gives nothing without a session.
 */
import { stubModule, routerCalls } from './support/next-navigation-stub';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { join } from 'node:path';
import * as React from 'react';
import type { JSDOM } from 'jsdom';
import { navAccessFor } from '../src/lib/nav-access-for';
import { visibleItems } from '../src/components/shell/nav-model';
import { onJumpAgain } from '../src/components/settings/jump';
import { buildSettingsIndex } from '../src/lib/settings-search/build';
import { mount, openDom } from './support/dom';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;
const SRC = join(__dirname, '../src');
const require = Module.createRequire(__filename);
const access = navAccessFor('super_admin');
const index = buildSettingsIndex(access);
let dom: JSDOM;
let asked: string[];
let answer: () => Promise<Response>;
const nextFrame = () => React.act(async () => void (await new Promise((done) => setTimeout(done, 10))));

beforeEach(() => {
  dom = openDom();
  const g = globalThis as Record<string, unknown>;
  g.requestAnimationFrame = dom.window.requestAnimationFrame = ((f: () => void) => setTimeout(f, 0)) as unknown as typeof requestAnimationFrame;
  asked = [];
  answer = async () => Response.json(index);
  g.fetch = async (url: string) => {
    asked.push(url);
    return url === '/api/settings-search' ? answer() : Response.json({ result: { items: [] } });
  };
  routerCalls.length = 0;
});
afterEach(() => dom.window.close());

async function openPalette(locale: 'en' | 'ar' = 'en') {
  // A new visit: the module keeps the index it has read
  const file = require.resolve('../src/lib/settings-search/client');
  delete require.cache[file];
  delete require.cache[require.resolve('../src/components/shell/CommandPalette')];
  const { CommandPalette } = require('../src/components/shell/CommandPalette') as typeof import('../src/components/shell/CommandPalette');
  const element = (open: boolean) => React.createElement(CommandPalette, { open, onClose: () => undefined, items: visibleItems(access), access });
  const page = await mount(element(false), locale);
  const before = [...asked];
  await page.render(element(true));
  await nextFrame();
  const options = (type?: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="command-option"]${type ? `[data-option="${type}"]` : ''}`)];
  const press = (key: string) => React.act(async () => void page.q('command-palette')!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true })));
  return { ...page, before, options, press };
}

describe('the search box', () => {
  it('reads the settings when it opens, not with the page', async () => {
    const p = await openPalette();
    assert.deepEqual(p.before, []);
    assert.deepEqual(asked, ['/api/settings-search']);
    assert.equal(p.q<HTMLInputElement>('command-input')!.placeholder, 'Search pages, settings, people…');
    await p.unmount();
  });

  it('shows the setting’s name and its place under a Settings title, and Enter opens it', async () => {
    const p = await openPalette();
    await p.type('command-input', 'billing cycle');
    const [first] = p.options();
    assert.equal(first!.getAttribute('data-option'), 'setting');
    assert.equal(first!.querySelector('[data-testid="command-setting-name"]')!.textContent, 'Cloudflare billing cycle start day');
    assert.equal(first!.querySelector('[data-testid="command-setting-place"]')!.textContent, 'Costs › Alert settings');
    assert.equal(first!.closest('[role="group"]')!.getAttribute('aria-label'), 'Settings');
    assert.equal(p.q('command-input')!.getAttribute('aria-activedescendant'), first!.id);
    await p.press('Enter');
    assert.deepEqual(routerCalls, ['push /costs/alerts?focus=thresholds.billingCycleStartDay#thresholds']);
    await p.unmount();
  });

  it('answers in Arabic', async () => {
    const p = await openPalette('ar');
    await p.type('command-input', 'دوره فوتره');
    const [first] = p.options('setting');
    assert.equal(first!.querySelector('[data-testid="command-setting-name"]')!.textContent, 'يوم بداية دورة فوترة Cloudflare');
    assert.equal(first!.closest('[role="group"]')!.getAttribute('aria-label'), 'الإعدادات');
    await p.unmount();
  });

  it('asks the page to go there again when its address already names the setting', async () => {
    const p = await openPalette();
    window.history.replaceState(null, '', '/costs/alerts?focus=thresholds.billingCycleStartDay#thresholds');
    let again = 0;
    const off = onJumpAgain(() => (again += 1));
    await p.type('command-input', 'billing cycle');
    await p.press('Enter');
    await nextFrame();
    assert.equal(again, 1);
    assert.deepEqual(routerCalls, []);
    off();
    await p.unmount();
  });

  it('shows the rest of the settings when asked, and stays open', async () => {
    const p = await openPalette();
    await p.type('command-input', 'limit');
    const some = p.options('setting').length;
    const more = p.options('all-settings')[0]!;
    assert.match(more.textContent!, /^Show all \d+ settings$/);
    await React.act(async () => more.click());
    assert.ok(p.options('setting').length > some);
    assert.equal(p.options('all-settings').length, 0);
    assert.deepEqual(routerCalls, []);
    await p.unmount();
  });

  it('keeps showing pages while the settings load, and says nothing matches only once they have', async () => {
    let done!: (r: Response) => void;
    answer = () => new Promise((resolve) => (done = resolve));
    const p = await openPalette();
    await p.type('command-input', 'costs');
    assert.ok(p.options('page').length > 0);
    await p.type('command-input', 'zzqqzz');
    await React.act(async () => void (await new Promise((r) => setTimeout(r, 400))));
    assertNoElement(p.q('command-empty'));
    await React.act(async () => done(Response.json(index)));
    assert.match(p.q('command-empty')!.textContent!, /zzqqzz/);
    await p.unmount();
  });

  it('says so when the settings could not be loaded, and pages still work', async () => {
    answer = async () => new Response(null, { status: 503 });
    const p = await openPalette();
    await p.type('command-input', 'costs');
    assert.ok(p.q('command-settings-failed'));
    assert.ok(p.options('page').length > 0);
    await p.unmount();
  });
});

describe('GET /api/settings-search', () => {
  const route = (role: string | null, tiers: () => Promise<unknown>) => {
    stubModule(join(SRC, 'lib/auth.ts'), { getAdminSession: async () => (role ? { user: { role } } : null) });
    stubModule(join(SRC, 'lib/api/creators.ts'), { listCreatorTierDefinitions: tiers });
    const file = require.resolve('../src/app/api/settings-search/route');
    delete require.cache[file];
    return (require(file) as typeof import('../src/app/api/settings-search/route')).GET();
  };
  const gold = async () => [{ id: 'gold', name: 'Gold', nameAr: null, uploads: true }];

  it('answers 401 without a session', async () => {
    const res = await route(null, gold);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
  });

  it('gives an admin the settings and the tiers’ names, and still the settings when the tiers fail', async () => {
    const body = await (await route('admin', gold)).text();
    assert.match(body, /"tier-gold"/);
    assert.doesNotMatch(body, /deepl-key\.key/);
    const without = await route('admin', async () => { throw new Error('down'); });
    assert.equal(without.status, 200);
    assert.match(await without.text(), /tiers-limits\.maxFileMb/);
  });

  it('never asks for the tiers for a review-only account', async () => {
    let calls = 0;
    const res = await route('content_reviewer', async () => { calls += 1; return []; });
    assert.equal(calls, 0);
    assert.doesNotMatch(await res.text(), /tiers-limits/);
  });
});
