/**
 * The card "!" and the shared tooltip (owner rule 2026-12-09: "all cards should have ! in a circle
 * showing tooltip and linking to admin help, all tags, icons, colors, progress bars, charts should have
 * tooltips"):
 *  - the help-id registry: every id has a label, a tooltip and a guide section in English and Arabic,
 *    is used on a page, and "Learn more" resolves through it to its section of the admin guide;
 *  - the components as rendered: the "!" is a named, focusable button; a tag's tooltip sits beside it,
 *    never in its text; no browser title tooltips;
 *  - their behaviour in a DOM: hover, focus, tap, Escape (focus returns), one open at a time, Tab
 *    reaches "Learn more" without closing it, a press outside closes, chart marks move with the arrow
 *    keys (mirrored in Arabic);
 *  - the coverage scan: every card, tag, icon, colour, bar and chart on the covered pages has help,
 *    and a new card without its "!" fails here.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { createTranslator } from '../src/i18n/translate';
import { HELP_ITEM_AREAS, allHelpIds, helpHref, parseHelpId, type HelpId } from '../src/lib/help/ids';
import { helpItemSearch, helpItemSections } from '../src/lib/help/items';
import { matchHelp } from '../src/lib/help/search';
import { helpAreas } from '../src/lib/help/content';
import { bubblePlacement, nextMarkIndex, nextTipMode, type TipEvent, type TipMode } from '../src/components/help/tip-model';
import { HelpCard } from '../src/components/help/HelpCard';
import { ChartTips, Tip, useControlTip } from '../src/components/help/Tip';
import { renderStatic } from './support/render';
import { EXEMPT_FILES, SRC, attr, isCardClass, scanCovered, scanSource } from './support/card-help-scan';
import { assertSameElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;

type Items = Record<string, Record<string, { label: string; tip: string; body: string }>>;
const itemsOf = (m: typeof en) => (m.help as unknown as { items: Items }).items;

describe('help ids: one registry, every text in both languages', () => {
  const ids = allHelpIds();

  it('ids are stable and readable: <area>.<lower-case-words>, unique', () => {
    assert.ok(ids.length > 50);
    assert.equal(new Set(ids.map((x) => x.id)).size, ids.length);
    for (const x of ids) {
      assert.match(x.id, /^[a-z]+(-[a-z]+)*\.[a-z0-9]+(-[a-z0-9]+)*$/, x.id);
      assert.deepEqual(parseHelpId(x.id), x);
    }
    assert.equal(parseHelpId('costs.nope'), null);
    assert.equal(parseHelpId('nope'), null);
  });

  it('"Learn more" resolves through the registry to the area guide at the id’s section', () => {
    assert.equal(helpHref('costs.budget'), '/help/costs#budget');
    assert.equal(helpHref('operations.agent-status'), '/help/operations#agent-status');
    for (const area of HELP_ITEM_AREAS) {
      const sections = helpItemSections(createTranslator('en'), area);
      assert.equal(new Set(sections.map((s) => s.anchor)).size, sections.length, `${area}: anchors unique`);
      for (const s of sections) assert.equal(s.href, `/help/${area}#${s.anchor}`);
    }
  });

  for (const [lang, messages] of [['en', en], ['ar', ar]] as const) {
    it(`every id has a label, a short tooltip and a guide section (${lang})`, () => {
      const items = itemsOf(messages);
      for (const { id, area, name } of ids) {
        const entry = items[area]?.[name];
        assert.ok(entry, `${lang}: ${id} has no help.items entry`);
        for (const field of ['label', 'tip', 'body'] as const) assert.ok(entry[field]?.trim(), `${lang}: ${id}.${field} is empty`);
        // The tooltip is the short version: one or two plain sentences
        assert.ok(entry.tip.length <= 240, `${lang}: ${id}.tip is ${entry.tip.length} characters`);
        assert.ok(entry.body.length > entry.tip.length * 0.6, `${lang}: ${id}.body should say more than the tooltip`);
      }
      // No entry the registry does not know (a renamed id leaves none behind)
      for (const area of Object.keys(items)) for (const name of Object.keys(items[area]!)) assert.ok(parseHelpId(`${area}.${name}`), `${lang}: help.items.${area}.${name} is not in the registry`);
    });
  }

  it('Arabic help says مرئي, never فيديو, and uses the Arabic comma', () => {
    const text = JSON.stringify(ar.help);
    assert.doesNotMatch(text, /فيديو/);
    assert.doesNotMatch(text, /[؀-ۿ] ?, ?[؀-ۿ]/, 'a Latin comma between Arabic words');
  });

  it('every id is used on a page, and every help="…" on a page is a registered id', () => {
    const files: string[] = [];
    const walk = (p: string) => {
      if (statSync(p).isDirectory()) for (const n of readdirSync(p)) walk(join(p, n));
      else if (/\.tsx?$/.test(p) && !p.includes(`${join('lib', 'help')}`) && !p.includes(join('i18n', 'messages'))) files.push(p);
    };
    walk(SRC);
    const source = files.map((f) => readFileSync(f, 'utf8')).join('\n');
    for (const { id } of ids) assert.ok(source.includes(`"${id}"`) || source.includes(`'${id}'`), `${id} is registered but no page uses it`);
    for (const m of source.matchAll(/(?<![a-zA-Z0-9_-])help(?:Id)?="([a-z]+\.[a-z0-9-]+)"/g)) assert.ok(parseHelpId(m[1]!), `help="${m[1]}" is not a registered id`);
  });

  it('the guide search finds a card by its name, in English and in Arabic', () => {
    const enHits = matchHelp(helpItemSearch(createTranslator('en')), 'budget');
    assert.ok(enHits.some((h) => h.href === '/help/costs#budget'));
    const arLabel = itemsOf(ar).costs!.budget!.label;
    const arHits = matchHelp(helpItemSearch(createTranslator('ar')), arLabel.replace(/^ال/, ''));
    assert.ok(arHits.some((h) => h.href === '/help/costs#budget'), `Arabic search for ${arLabel}`);
  });

  it('an area that also has setting help (Platform settings) shares its page without an anchor clash', () => {
    for (const area of helpAreas('en')) {
      if (!(HELP_ITEM_AREAS as readonly string[]).includes(area.area)) continue;
      const settings = new Set(area.settings.map((s) => s.anchor));
      const cards = helpItemSections(createTranslator('en'), area.area as (typeof HELP_ITEM_AREAS)[number]);
      assert.ok(cards.length > 0, `${area.area} has card help`);
      for (const c of cards) assert.ok(!settings.has(c.anchor), `${area.area}: #${c.anchor} is both a setting and a card`);
    }
  });
});

describe('tooltip behaviour (tip-model)', () => {
  const run = (events: TipEvent[], from: TipMode = 'closed') => events.reduce(nextTipMode, from);

  it('hover opens and leaving closes; focus opens; a tap pins and a second tap closes', () => {
    assert.equal(run(['enter']), 'hover');
    assert.equal(run(['enter', 'leave']), 'closed');
    assert.equal(run(['focus']), 'focus');
    assert.equal(run(['press']), 'pinned');
    assert.equal(run(['press', 'press']), 'closed');
    // A focused tooltip stays while the pointer leaves; the keyboard closes it with Escape or by moving on
    assert.equal(run(['focus', 'leave']), 'focus');
    assert.equal(run(['focus', 'escape']), 'closed');
    assert.equal(run(['focus', 'blur']), 'closed');
    // Pinned stays through the pointer leaving; a press outside or another tooltip closes it
    assert.equal(run(['press', 'leave']), 'pinned');
    assert.equal(run(['press', 'outside']), 'closed');
    assert.equal(run(['press', 'other']), 'closed');
  });

  it('places the bubble below its anchor, above when there is no room, inside the screen both ways', () => {
    const vp = { width: 390, height: 800 };
    const below = bubblePlacement({ left: 40, top: 100, right: 60, bottom: 120 }, { width: 300, height: 120 }, vp, false);
    assert.equal(below.side, 'below');
    assert.equal(below.top, 128);
    assert.ok(below.left >= 8 && below.left + below.width <= 382);
    const above = bubblePlacement({ left: 40, top: 740, right: 60, bottom: 760 }, { width: 300, height: 120 }, vp, false);
    assert.equal(above.side, 'above');
    assert.ok(above.top + 120 <= 740);
    // Right to left: it hangs from the anchor's right edge, still inside the screen
    const rtl = bubblePlacement({ left: 340, top: 100, right: 360, bottom: 120 }, { width: 300, height: 120 }, vp, true);
    assert.ok(rtl.left + rtl.width <= 382 && rtl.left + rtl.width >= 360 - 1);
    // Wider than a phone: narrowed to it
    assert.equal(bubblePlacement({ left: 10, top: 10, right: 20, bottom: 20 }, { width: 600, height: 50 }, { width: 320, height: 600 }, false).width, 304);
  });

  it('chart marks: arrows step, Home and End go to the ends, mirrored right to left', () => {
    assert.equal(nextMarkIndex(5, 2, 'ArrowRight', false), 3);
    assert.equal(nextMarkIndex(5, 4, 'ArrowRight', false), 4);
    assert.equal(nextMarkIndex(5, 0, 'ArrowLeft', false), 0);
    assert.equal(nextMarkIndex(5, 2, 'Home', false), 0);
    assert.equal(nextMarkIndex(5, 2, 'End', false), 4);
    // In Arabic time runs right to left: Home is the right-most (first) mark
    assert.equal(nextMarkIndex(5, 2, 'Home', true), 4);
    assert.equal(nextMarkIndex(5, 2, 'End', true), 0);
    assert.equal(nextMarkIndex(5, 2, 'Tab', false), null);
    assert.equal(nextMarkIndex(0, 0, 'ArrowRight', false), null);
  });
});

describe('the card "!" and tooltips as rendered', () => {
  const card = (locale: 'en' | 'ar', help: HelpId = 'costs.budget') =>
    renderStatic(React.createElement(HelpCard, { help, className: 'cost-panel p-5', 'data-testid': 'c' }, React.createElement('h2', null, 'Title')), locale);

  for (const locale of ['en', 'ar'] as const) {
    it(`a card carries a named "!" button that links to its guide section (${locale})`, () => {
      const items = itemsOf(locale === 'ar' ? ar : en);
      const label = items.costs!.budget!.label;
      const html = card(locale);
      assert.match(html, /^<section data-testid="c" class="aun-help-card cost-panel p-5" data-help-card="costs.budget"><span class="aun-card-help"/);
      const name = (locale === 'ar' ? 'عن هذه البطاقة: ' : 'About this card: ') + label;
      assert.match(html, new RegExp(`role="button" tabindex="0" class="aun-card-help-btn" aria-label="${name}" aria-expanded="false" aria-controls="([^"]+)-pop" aria-describedby="\\1-text"`));
      // The "!" is drawn by CSS: the card's own text gains nothing
      assert.match(html, /class="aun-card-help-btn"[^>]*><\/span>/);
      assert.match(html, /popover="manual"/);
      assert.ok(html.includes(items.costs!.budget!.tip));
      assert.match(html, /<a class="aun-help-more" href="\/help\/costs#budget"/);
      assert.ok(html.includes((locale === 'ar' ? ar : en).adminHelp.learnMore));
      assert.doesNotMatch(html, /\stitle="/);
    });
  }

  it('a <dl> group card holds only <dt> and <dd>: its "!" is in a trailing <dd>', () => {
    const html = renderStatic(
      React.createElement('dl', null, React.createElement(HelpCard, { as: 'div', dl: true, help: 'costs.budget' }, React.createElement('dt', null, 'Term'), React.createElement('dd', null, '1'))),
      'en',
    );
    assert.match(html, /^<dl><div class="aun-help-card aun-help-card-dl " data-help-card="costs.budget"><dt>Term<\/dt><dd>1<\/dd><dd class="aun-card-help-dd"><span class="aun-card-help"[^>]*>/);
    assert.match(html, /<\/span><\/dd><\/div><\/dl>$/);
  });

  it('a tag keeps its own text: the tooltip is its next sibling, it is focusable and described by it', () => {
    const html = renderStatic(React.createElement(Tip, { help: 'costs.provenance', className: 'cost-pill', 'data-testid': 'p' }, 'Final'), 'en');
    const m = html.match(/^<span class="aun-tip cost-pill" data-testid="p" tabindex="0" aria-describedby="([^"]+)-text" data-tip-help="costs.provenance" data-tip-state="closed">Final<\/span><span id="\1-pop" popover="manual"/);
    assert.ok(m, html);
    assert.ok(html.includes(`id="${m[1]}-text"`));
    assert.ok(html.includes(itemsOf(en).costs!.provenance!.tip));
  });

  it('a bare icon, colour or bar is an image named by its label and figures', () => {
    const html = renderStatic(React.createElement(Tip, { help: 'costs.share-bar', icon: true, detail: '42% of this month', className: 'cost-bar-track' }), 'en');
    assert.match(html, new RegExp(`role="img" aria-label="${itemsOf(en).costs!['share-bar']!.label}: 42% of this month"`));
    assert.match(html, /class="aun-tip-detail" data-testid="tip-detail">42% of this month</);
  });

  it('chart marks carry their figures for the shared bubble; no SVG <title> anywhere', () => {
    const html = renderStatic(
      React.createElement(ChartTips, { help: 'costs.spark', as: 'span' }, React.createElement('span', { 'data-tip': 'Dec 1: $1.00', tabIndex: 0, role: 'img', 'aria-label': 'Dec 1: $1.00' })),
      'en',
    );
    assert.match(html, /^<span class="aun-chart-tips[^"]*" data-tip-state="closed"><span data-tip="Dec 1: \$1.00" tabindex="0"/);
    assert.match(html, /href="\/help\/costs#spark"/);
    assert.doesNotMatch(html, /<title>/);
  });
});

describe('tooltips in a DOM: hover, focus, tap, Escape, one at a time', () => {
  let dom: JSDOM;
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'CustomEvent', 'getComputedStyle'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
  });
  after(() => dom.window.close());

  async function mount(el: React.ReactElement, locale: 'en' | 'ar' = 'en') {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('../src/i18n/I18nProvider');
    const container = document.createElement('div');
    container.setAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
    document.body.appendChild(container);
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    const root = createRoot(container);
    await React.act(async () => root.render(React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale, theme: null }, el)));
    const q = (sel: string) => container.querySelector<HTMLElement>(sel)!;
    const act = (fn: () => void) => React.act(async () => fn());
    const key = (target: Element, k: string) => act(() => void target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
    const click = (target: Element) => act(() => void target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })));
    const done = () => React.act(async () => root.unmount()).then(() => { container.remove(); outside.remove(); });
    return { container, outside, q, act, key, click, done };
  }

  it('the "!": focus shows it, Escape closes it and keeps focus on the button, a tap pins it', async () => {
    const r = await mount(React.createElement(HelpCard, { help: 'costs.budget', className: 'cost-panel' }, React.createElement('p', null, 'Body')));
    const btn = r.q('[data-testid="card-help-button"]');
    const pop = r.q('[data-testid="card-help-pop"]');
    await r.act(() => btn.focus());
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    assert.ok(pop.hasAttribute('data-open'), 'open on focus');
    await r.key(btn, 'Escape');
    assert.equal(btn.getAttribute('aria-expanded'), 'false');
    assert.ok(!pop.hasAttribute('data-open'));
    assertSameElement(document.activeElement, btn, 'focus stays on the "!"');
    await r.click(btn);
    assert.equal(r.q('[data-testid="card-help"]').dataset.tipState, 'pinned');
    await r.click(btn);
    assert.equal(r.q('[data-testid="card-help"]').dataset.tipState, 'closed');
    // Enter and Space work as on a button
    await r.key(btn, 'Enter');
    assert.equal(r.q('[data-testid="card-help"]').dataset.tipState, 'pinned');
    // A press outside closes it
    await r.act(() => void document.body.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true })));
    assert.equal(r.q('[data-testid="card-help"]').dataset.tipState, 'closed');
    await r.done();
  });

  it('a tag: focus opens; Tab moves into "Learn more" without closing; leaving for the page closes; its text stays its own', async () => {
    const r = await mount(React.createElement('div', null, React.createElement(Tip, { help: 'operations.job-status', 'data-testid': 'chip' }, 'Queued')));
    const chip = r.q('[data-testid="chip"]');
    assert.equal(chip.textContent, 'Queued');
    const pop = chip.nextElementSibling as HTMLElement;
    assert.equal(pop.getAttribute('popover'), 'manual');
    assert.equal(chip.getAttribute('aria-describedby'), pop.querySelector('.aun-help-text')!.id);
    await r.act(() => chip.focus());
    assert.equal(chip.dataset.tipState, 'focus');
    const more = pop.querySelector<HTMLAnchorElement>('[data-testid="tip-more"]')!;
    assert.equal(more.getAttribute('href'), '/help/operations#job-status');
    await r.act(() => more.focus());
    assert.equal(chip.dataset.tipState, 'focus', 'still open with focus on Learn more');
    await r.key(more, 'Escape');
    assert.equal(chip.dataset.tipState, 'closed');
    assertSameElement(document.activeElement, chip, 'Escape from the bubble returns focus to the tag');
    await r.act(() => chip.focus());
    await r.act(() => r.outside.focus());
    assert.equal(chip.dataset.tipState, 'closed', 'focus left for the page');
    await r.done();
  });

  for (const focusTarget of ['outside button', 'another tooltip trigger'] as const) {
    it(`Escape dismisses a hover tooltip while focus stays on ${focusTarget}`, async () => {
      Object.defineProperty(dom.window, 'matchMedia', { configurable: true, value: () => ({ matches: true }) });
      const r = await mount(React.createElement('div', null,
        React.createElement(Tip, { text: 'First tooltip', 'data-testid': 'first' }, 'A'),
        React.createElement(Tip, { text: 'Second tooltip', 'data-testid': 'second' }, 'B'),
      ));
      try {
        const focused = focusTarget === 'outside button' ? r.outside : r.q('[data-testid="first"]');
        const hovered = r.q('[data-testid="second"]');
        const bubble = hovered.nextElementSibling!;
        await r.act(() => focused.focus());
        await React.act(async () => {
          hovered.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 350));
        });
        assert.ok(bubble.hasAttribute('data-open'));
        assertSameElement(document.activeElement, focused);
        await r.key(focused, 'Escape');
        assert.ok(!bubble.hasAttribute('data-open'));
        assertSameElement(document.activeElement, focused);
      } finally {
        Reflect.deleteProperty(dom.window, 'matchMedia');
        await r.done();
      }
    });
  }

  it('one tooltip at a time: opening another closes the first', async () => {
    const r = await mount(
      React.createElement('div', null, React.createElement(Tip, { help: 'costs.provenance', 'data-testid': 'a' }, 'A'), React.createElement(Tip, { help: 'costs.jump', 'data-testid': 'b' }, 'B')),
    );
    await r.click(r.q('[data-testid="a"]'));
    assert.equal(r.q('[data-testid="a"]').dataset.tipState, 'pinned');
    await r.click(r.q('[data-testid="b"]'));
    assert.equal(r.q('[data-testid="b"]').dataset.tipState, 'pinned');
    assert.equal(r.q('[data-testid="a"]').dataset.tipState, 'closed');
    await r.done();
  });

  it('a control is its own trigger: keyboard focus shows its tooltip, Escape and a press close it, the press still acts, no title', async () => {
    let pressed = 0;
    const SignOut = () => {
      const tip = useControlTip('Sign out of admin@example.test');
      return React.createElement(
        React.Fragment,
        null,
        React.createElement('button', { ...tip.props, type: 'button', 'aria-label': 'Sign out', 'data-testid': 'ctl', onClick: () => pressed++ }, '⎋'),
        tip.bubble,
      );
    };
    const r = await mount(React.createElement(SignOut));
    const ctl = r.q('[data-testid="ctl"]');
    const pop = r.q('[data-testid="control-tip-pop"]');
    assert.ok(!ctl.hasAttribute('title'), 'no browser title tooltip');
    assert.equal(ctl.dataset.tipState, 'closed');
    await r.act(() => ctl.focus());
    assert.equal(ctl.dataset.tipState, 'focus');
    assert.ok(pop.hasAttribute('data-open'));
    assert.match(pop.textContent ?? '', /Sign out of admin@example\.test/);
    await r.key(ctl, 'Escape');
    assert.equal(ctl.dataset.tipState, 'closed');
    assert.ok(!pop.hasAttribute('data-open'));
    assertSameElement(document.activeElement, ctl, 'focus stays on the control');
    await r.act(() => r.outside.focus());
    await r.act(() => ctl.focus());
    assert.equal(ctl.dataset.tipState, 'focus');
    await r.click(ctl);
    assert.equal(ctl.dataset.tipState, 'closed', 'a press closes it');
    assert.equal(pressed, 1, 'and the control still does its own thing');
    await r.done();
  });

  for (const locale of ['en', 'ar'] as const) {
    it(`chart marks: focus shows a mark's figures, the arrow keys move along them, one tab stop (${locale})`, async () => {
      const marks = ['Dec 1: $1.00', 'Dec 2: $2.00\nAlerts: 1', 'Dec 3: $3.00'];
      const r = await mount(
        React.createElement(
          ChartTips,
          { help: 'costs.ledger-daily', testId: 'chart' },
          ...marks.map((tip, i) => React.createElement('span', { key: i, 'data-tip': tip, tabIndex: i === 0 ? 0 : -1, role: 'img', 'aria-label': tip, 'data-i': i })),
        ),
        locale,
      );
      // jsdom has no layout: give each mark a box, left to right in drawing order
      r.container.querySelectorAll<HTMLElement>('[data-tip]').forEach((el, i) => {
        el.getClientRects = () => [{}] as unknown as DOMRectList;
        el.getBoundingClientRect = () => ({ left: i * 10, right: i * 10 + 8, top: i, bottom: 20 + i, width: 8, height: 20, x: i * 10, y: 0, toJSON() {} }) as DOMRect;
      });
      const mark = (i: number) => r.q(`[data-i="${i}"]`);
      const lines = () => [...r.q('[data-testid="chart-tip-pop"]').querySelectorAll('[data-testid="tip-detail"]')].map((x) => x.textContent);
      await r.act(() => mark(0).focus());
      assert.deepEqual(lines(), ['Dec 1: $1.00']);
      const pop = r.q('[data-testid="chart-tip-pop"]');
      assert.equal(pop.style.top, '28px');
      await r.key(mark(0), 'ArrowRight');
      assert.equal(pop.style.top, '29px');
      assertSameElement(document.activeElement, mark(1));
      assert.deepEqual(lines(), ['Dec 2: $2.00', 'Alerts: 1']);
      assert.deepEqual([0, 1, 2].map((i) => mark(i).tabIndex), [-1, 0, -1], 'one tab stop, on the focused mark');
      await r.key(mark(1), 'Home');
      assertSameElement(document.activeElement, mark(locale === 'ar' ? 2 : 0));
      await r.key(document.activeElement!, 'Escape');
      assert.equal(r.q('[data-testid="chart"]').dataset.tipState, 'closed');
      await r.done();
    });
  }
});

describe('coverage: every card, tag, icon, colour, bar and chart on the covered pages has help', () => {
  it('the covered pages and components have no card without "!" and no sign without a tooltip', () => {
    const findings = scanCovered();
    assert.deepEqual(findings.map((f) => `${f.file}:${f.line} [${f.rule}] ${f.message}`), []);
  });

  it('every file left out of the scan exists and says why', () => {
    for (const [file, reason] of Object.entries(EXEMPT_FILES)) {
      assert.ok(statSync(join(SRC, file)).isFile(), `${file} is listed in EXEMPT_FILES but does not exist`);
      assert.ok(reason.trim().length > 20, `${file} needs a real reason`);
    }
  });

  const scan = (src: string) => scanSource('x.tsx', src).map((f) => f.rule);
  it('a new card without its "!" fails, as does a tag, icon, chart or chip without a tooltip', () => {
    assert.deepEqual(scan('<section className="cost-panel p-5"><h2>New</h2></section>'), ['card']);
    assert.deepEqual(scan('<div className="rounded border border-border bg-surface-2 p-4">x</div>'), ['card']);
    assert.deepEqual(scan('<HelpCard help="costs.budget" className="cost-panel p-5"><h2>New</h2></HelpCard>'), []);
    assert.deepEqual(scan('<progress max={100} value={50} />'), ['sign']);
    assert.deepEqual(scan('<div role="progressbar" />'), ['sign']);
    assert.deepEqual(scan('<section className="rounded-lg border p-4"><div><h3>Library</h3></div><dl><dt>Verified</dt><dd>1</dd></dl></section>'), ['card']);
    assert.deepEqual(scan('<span className="cost-pill">Final</span>'), ['sign']);
    assert.deepEqual(scan('<Tip help="costs.provenance" className="cost-pill">Final</Tip>'), []);
    assert.deepEqual(scan('<span aria-hidden="true" className="inline-block h-2 w-2 rounded-full" style={{ background: c }} />'), ['sign']);
    assert.deepEqual(scan('<svg viewBox="0 0 24 24"><path d="M0 0" /></svg>'), ['icon']);
    assert.deepEqual(scan('<Tip help="costs.banner-icon" icon><svg viewBox="0 0 24 24" /></Tip>'), []);
    assert.deepEqual(scan('<svg data-help-exempt="inside a labelled button" viewBox="0 0 24 24" />'), []);
    assert.deepEqual(scan('<StackedBarChart title="t" />'), ['chart']);
    assert.deepEqual(scan('<TimeSeriesChart help="operations.metric-chart" title="t" />'), []);
    assert.deepEqual(scan('<Chip tone="bad">Failed</Chip>'), ['chip']);
    assert.deepEqual(scan('<Chip tone="bad" help="operations.job-status">Failed</Chip>'), []);
    // A status chip coloured from a lookup, and a bar's fill, are signs too
    assert.deepEqual(scan('<span className={`rounded px-2 py-0.5 font-medium ${WORKFLOW_STATUS_CHIP[s]}`}>Approved</span>'), ['sign']);
    assert.deepEqual(scan('<div className="h-2 rounded bg-surface-2"><div className="h-2 bg-accent rounded" style={{ width: `${p}%` }} /></div>'), ['sign']);
    assert.deepEqual(scan('<DeliveryChip status={s} label={l} />'), ['chip']);
    assert.deepEqual(scan('<DeliveryChip status={s} label={l} help="auth-requests.delivery" />'), []);
    // A card component that takes the help id renders its own HelpCard
    assert.deepEqual(scan('<ContactMessageArticle className={cardClass} help="contact.message">x</ContactMessageArticle>'), []);
  });

  it('a comment between props never hides the rest of the tag', () => {
    const src = `<Actions\n  // the route's own check\n  can={can}\n/>\n<section className={cardClass}><h2>x</h2></section>`;
    assert.deepEqual(scan(src), ['card']);
    assert.deepEqual(scan(`<Actions\n  /* it's fine */\n  can={can}\n/>`), []);
  });

  it('a card that is a <dt>/<dd> group in a <dl> takes dl, so its "!" is not a stray child of the group', () => {
    const tile = (props: string) => `<dl><HelpCard as="div"${props} help="operations.dlq" className="p-4"><dt>DLQ</dt><dd>{n}</dd>{sub && <dd>{sub}</dd>}</HelpCard></dl>`;
    assert.deepEqual(scan(tile('')), ['dl']);
    assert.deepEqual(scan(tile(' dl')), []);
    // A <dl> deeper inside the card is the card's content, not the card
    assert.deepEqual(scan('<HelpCard help="operations.dlq" className="p-4"><h2>Totals</h2><dl><div><dt>a</dt><dd>1</dd></div></dl></HelpCard>'), []);
    assert.deepEqual(scan('<HelpCard help="operations.dlq" className="p-4"><Row /><p>x</p></HelpCard>'), []);
  });

  it('reads attributes and classes without building a pattern from them', () => {
    assert.equal(attr('<x help="a.b" data-help="c">', 'help'), 'a.b');
    assert.equal(attr("<x data-help='c'>", 'help'), null);
    assert.equal(attr('<x help={`a.b`}>', 'help'), 'a.b');
    assert.equal(attr('<x help={id}>', 'help'), '{expr}');
    assert.equal(attr('<x title="a\\b(">', 'title'), 'a\\b(');
    assert.ok(isCardClass('rounded-lg border bg-surface p-4'));
    assert.ok(isCardClass('`${x} cost-panel`'));
    assert.ok(!isCardClass('cost-panel-x p-4'));
  });

  it('browser title tooltips fail; an exemption needs its reason', () => {
    assert.deepEqual(scan('<span title={name}>{short}</span>'), ['title']);
    assert.deepEqual(scan('<rect x={1}><title>Dec 1</title></rect>'), ['title']);
    assert.deepEqual(scan('<section data-help-exempt="" className="cost-panel" />'), ['exempt']);
    // Rows, cells, links and controls are never cards
    assert.deepEqual(scan('<li className="cost-tile p-3">row</li>'), []);
    // A type argument is not JSX
    assert.deepEqual(scan('const [m, setM] = useState<Mode>("x");'), []);
  });

  it('a button may exempt the tags inside it once, with a reason; tags after it still need tooltips', () => {
    const tag = '<span className="rounded-full border px-2 text-xs">Off</span>';
    assert.deepEqual(scan(`<button>${tag}</button>`), ['sign']);
    assert.deepEqual(scan(`<div><button data-help-exempt-within="tags name the rule it opens"><span>${tag}</span></button>${tag}</div>`), ['sign']);
    assert.deepEqual(scan(`<button data-help-exempt-within="">${tag}</button>`), ['exempt']);
    assert.deepEqual(scan(`<div data-help-exempt-within="the row's own label">${tag}<svg viewBox="0 0 1 1" /></div>`), []);
  });

  it('a tooltip inside a link, button, summary or label fails: a control cannot sit in a control', () => {
    assert.deepEqual(scan('<Link href="/x"><Chip help="media.run-status" tone="good">Done</Chip></Link>'), ['nested']);
    assert.deepEqual(scan('<summary><Tip help="costs.env-colours" icon /></summary>'), ['nested']);
    assert.deepEqual(scan('<label><LocalTime value={at} /></label>'), ['nested']);
    // Told it is inside a control, a time or an id drops its own tooltip
    assert.deepEqual(scan('<a href="/x"><LocalTime value={at} inControl /> <MonoId value={id} inControl /></a>'), []);
    // Beside the link is fine
    assert.deepEqual(scan('<li><Link href="/x">Run</Link><Chip help="media.run-status" tone="good">Done</Chip></li>'), []);
  });
});
