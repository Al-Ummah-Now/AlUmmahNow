import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '../src/i18n/I18nProvider';
import Module from 'node:module';
import type { DiscoveryAdminState } from '@al-ummah/shared-types';
import { JSDOM } from 'jsdom';
import { parsePlace, placeGroups, placeValue, type PinPlace } from '../src/components/discovery/pin-model';
import { assertSameElement } from './support/elements';

Object.assign(globalThis, { React });
const categories = [{ value: 'quran', label: { en: 'Quran', ar: 'القرآن' } }];

const requireFromTest = Module.createRequire(__filename);
const actionPath = requireFromTest.resolve('../src/lib/api/discovery');
const actions = new Module(actionPath);
const calls: Array<{ source: string; body: unknown }> = [];
const record = (source: string) => async (body: unknown) => {
  calls.push({ source, body });
  return { ok: true, data: { pin: { id: 'pin' } } };
};
actions.exports = { addFeaturedPin: record('featured'), addDiscoveryPin: record('slot') };
actions.loaded = true;
requireFromTest.cache[actionPath] = actions;
const { PinForm } = requireFromTest('../src/components/discovery/PinForm') as typeof import('../src/components/discovery/PinForm');
const Provider = I18nProvider as React.FC<{ locale: 'en' | 'ar'; theme: null; children?: React.ReactNode }>;

function render(place: PinPlace, locale: 'en' | 'ar', fixed = false) {
  const element = React.createElement(PinForm, {
    categories, initialPlace: place, ...(fixed ? { video: { id: 'v1', name: 'Tafsir' } } : {}),
    onError: () => undefined, onPinned: () => undefined,
  });
  return renderToStaticMarkup(React.createElement(Provider, { locale, theme: null }, element));
}

describe('unified pin form', () => {
  it('offers audience and site language for the top of a page and folds the schedule', () => {
    const html = render({ kind: 'top', surface: 'explore' }, 'en');
    assert.match(html, /Explore › Top/);
    assert.match(html, /pin-form-video-input/);
    assert.match(html, /pin-form-audience/);
    assert.match(html, /pin-form-language/);
    assert.doesNotMatch(html, /pin-form-slot|<details[^>]* open/);
  });
  it('uses a localized category and a slot for a preselected video', () => {
    const html = render({ kind: 'slot', rail: 'category:quran' }, 'ar', true);
    assert.match(html, /القرآن/);
    assert.match(html, /pin-form-slot/);
    assert.match(html, /Tafsir/);
    assert.doesNotMatch(html, /pin-form-audience|pin-form-language|pin-form-video-input|فيديو/);
  });
  it('round trips every listed destination and rejects unknown places', () => {
    for (const group of placeGroups(categories)) for (const place of group.places) assert.deepEqual(parsePlace(placeValue(place)), place);
    assert.equal(parsePlace('slot:missing'), null);
  });
});

it('keeps empty-video validation focused with suggestions closed, then submits top and slot pins', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ result: { items: [
    { id: 'v1', kind: 'video', label: 'Tafsir' },
  ] } }));
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  for (const k of ['window', 'document', 'HTMLElement', 'Node', 'Event', 'getComputedStyle'] as const) {
    Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true });
  }
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const saved: string[] = [];
  try {
    const empty = React.createElement(PinForm, { categories, onError: () => undefined, onPinned: () => undefined });
    await React.act(async () => root.render(React.createElement(Provider, { locale: 'en', theme: null }, empty)));
    await React.act(async () => {
      document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    const picker = document.querySelector('[data-testid="pin-form-video-input"]')!;
    const alert = document.querySelector('[role="alert"][data-testid="pin-form-video-error"]')!;
    assertSameElement(document.activeElement, picker);
    assert.equal(alert.textContent, 'Choose a video from the list.');
    assert.ok(alert.compareDocumentPosition(picker) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    assert.equal(picker.getAttribute('aria-invalid'), 'true');
    assert.ok(picker.getAttribute('aria-describedby')?.split(' ').includes(alert.id));
    const list = document.querySelector<HTMLElement>('[data-testid="pin-form-video-list"]')!;
    assert.equal(list.hidden, true);
    assert.equal(picker.getAttribute('aria-expanded'), 'false');
    for (const event of [
      new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      new dom.window.MouseEvent('click', { bubbles: true }),
    ]) {
      await React.act(async () => { picker.dispatchEvent(event); });
      assert.equal(list.hidden, false);
      await React.act(async () => {
        document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      });
      assertSameElement(document.activeElement, picker);
      assert.equal(list.hidden, true);
    }
    const destinations: PinPlace[] = [{ kind: 'top', surface: 'home' }, { kind: 'slot', rail: 'new' }];
    for (const place of destinations) {
      const form = React.createElement(PinForm, {
        key: place.kind, categories, initialPlace: place, video: { id: 'v1', name: 'Tafsir' },
        onError: (message: string) => assert.equal(message, ''), onPinned: (added) => saved.push(added.source),
      });
      await React.act(async () => root.render(React.createElement(Provider, { locale: 'en', theme: null }, form)));
      await React.act(async () => {
        document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      });
    }
    const schedule = { startsAt: null, endsAt: null, note: null };
    assert.deepEqual(saved, ['featured', 'slot']);
    assert.deepEqual(calls, [
      { source: 'featured', body: { surface: 'home', video: 'v1', audience: 'everyone', language: 'any', ...schedule } },
      { source: 'slot', body: { rail: 'new', kind: 'video', target: 'v1', position: 1, ...schedule } },
    ]);
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});

it('offers Make this one win when the losing pin is beyond the visible row', () => {
  const { UnifiedPins } = requireFromTest('../src/app/(protected)/discovery/UnifiedPins') as typeof import('../src/app/(protected)/discovery/UnifiedPins');
  const at = '2026-12-10T12:00:00Z';
  const initial: DiscoveryAdminState = {
    categories, canManage: true, exclusions: [], homeRails: [], status: null,
    featured: { modes: { home: 'automatic', explore: 'automatic' }, pins: [], never: [] },
    pins: ['winner', 'loser'].map(id => ({ id, rail: 'new', kind: 'video', targetId: id, title: id, position: 12, state: 'active',
      note: null, startsAt: null, endsAt: null, createdBy: 'admin', updatedBy: null, createdAt: at, updatedAt: at })),
    pinStatus: { at, ranking: false, pins: [{ pinId: 'loser', source: 'slot', kind: 'not_showing', reason: 'past_rail_end',
      slots: { en: null, ar: null }, showingTo: [], liveSince: null, updatingUntil: null,
      beatenBy: [{ pinId: 'winner', why: 'newest', viewer: 'guests', language: 'en' }] }] },
  };
  const list = React.createElement(UnifiedPins, { initial, onError: () => undefined, onNotice: () => undefined });
  const html = renderToStaticMarkup(React.createElement(Provider, { locale: 'en', theme: null }, list));
  assert.match(html, /Make this one win/);
});
