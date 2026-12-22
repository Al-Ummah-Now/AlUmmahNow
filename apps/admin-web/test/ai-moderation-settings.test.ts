/**
 * AI moderation settings (owner 2026-12-15: "the categories list is too long"; "why spam has hide others
 * dont"): the categories in three folding groups with a summary each, a bulk setter per group, changed
 * values marked against the defaults, the auto-hide limit explained in en and ar, and the signals list's
 * one-click Restore of what the AI hid.
 */
import './support/next-navigation-stub';
import { routerCalls } from './support/next-navigation-stub';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { renderToStaticMarkup } from 'react-dom/server';
import * as React from 'react';
import { DEFAULT_MODERATION_POLICIES, LLAMA_GUARD_CATEGORIES, type ModerationSignal } from '@al-ummah/shared-types';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { PolicyGroups } from '../src/app/(protected)/moderation/ai/settings/PolicyGroups';
import { POLICY_GROUPS, bulkPatches, changedFields, effectivePolicy, summarize, type Policies } from '../src/app/(protected)/moderation/ai/settings/policy-groups';
import { RestoreButton } from '../src/app/(protected)/moderation/ai/RestoreButton';
import { SignalCards } from '../src/app/(protected)/moderation/ai/SignalCards';
import { createTranslator } from '../src/i18n/translate';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

(globalThis as unknown as { React: unknown }).React = React;

const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
const html = (node: React.ReactElement, locale: 'en' | 'ar' = 'en') => renderToStaticMarkup(React.createElement(Provider, { locale, theme: 'dark' }, node) as never);
const groups = (props: Partial<React.ComponentProps<typeof PolicyGroups>> = {}) => React.createElement(PolicyGroups, { policies: {}, readOnly: false, onChange: () => undefined, ...props });

describe('policy groups (logic)', () => {
  it('every category is in exactly one group', () => {
    const all = POLICY_GROUPS.flatMap((g) => g.categories).sort();
    assert.deepEqual(all, Object.keys(DEFAULT_MODERATION_POLICIES).sort());
    assert.deepEqual(POLICY_GROUPS[0]!.categories, Object.keys(LLAMA_GUARD_CATEGORIES));
  });

  it('a group sums up how many are on, their mode and action, and how many changed', () => {
    const [safety, , spam] = POLICY_GROUPS;
    assert.deepEqual(summarize(safety!, {}), { total: 14, on: 14, mode: 'shadow', action: 'mixed', changed: 0 });
    const stored: Policies = { S1: { enabled: false }, S2: { mode: 'enforce' } };
    assert.deepEqual(summarize(safety!, stored), { total: 14, on: 13, mode: 'mixed', action: 'mixed', changed: 2 });
    assert.deepEqual(summarize(spam!, { spam: { enabled: false }, charity_scam: { enabled: false } }), { total: 2, on: 0, mode: null, action: null, changed: 2 });
  });

  it('changed means different from the default, whatever was stored', () => {
    assert.deepEqual(changedFields('spam', effectivePolicy('spam', { spam: { threshold: 0.9, mode: 'shadow' } })), []);
    assert.deepEqual(changedFields('spam', effectivePolicy('spam', { spam: { threshold: 0.8, mode: 'enforce' } })), ['mode', 'threshold']);
  });

  it('a bulk hide reaches only the categories that may be hidden', () => {
    const community = POLICY_GROUPS[1]!;
    for (const patch of Object.values(bulkPatches(community, { action: 'hide' }))) assert.equal(patch.action, 'flag');
    assert.deepEqual(bulkPatches(POLICY_GROUPS[2]!, { action: 'hide', mode: 'enforce' }), { spam: { action: 'hide', mode: 'enforce' }, charity_scam: { action: 'hide', mode: 'enforce' } });
  });
});

describe('policy groups (rendered)', () => {
  for (const [locale, m] of [['en', en], ['ar', ar]] as const) {
    it(`explains why only spam and charity scams can be hidden (${locale})`, () => {
      const doc = JSDOM.fragment(html(groups(), locale));
      const explain = doc.querySelector('[data-testid="ai-auto-hide-explain"]')!;
      assert.ok(explain.textContent!.includes(m.ai.autoHideExplain));
      // Collapsed by default: three short headers with their summary, no rows
      const summaries = [...doc.querySelectorAll('[data-testid="ai-policy-group"]')];
      assert.deepEqual(summaries.map((g) => g.getAttribute('data-group')), ['safety', 'community', 'spam']);
      assert.ok(summaries.every((g) => !g.hasAttribute('open')));
      const state = doc.querySelector('[data-group="safety"] [data-testid="ai-policy-group-state"]')!.textContent!;
      assert.ok(state.includes(m.aiMode.shadow) && state.includes(m.ai.groupMixed));
      if (locale === 'ar') assert.ok(!/[0-9]/.test(state), `Arabic digits: ${state}`);
    });
  }

  it('rows show human names with the S-code beside, and Hide only for spam and charity scams', () => {
    const doc = JSDOM.fragment(html(groups({ initialOpen: ['safety', 'community', 'spam'] })));
    const row = doc.querySelector('[data-category="S10"]')!;
    assert.ok(row.textContent!.includes(en.aiCategory.S10) && row.textContent!.includes('S10'));
    const hideOptions = [...doc.querySelectorAll('[data-testid="ai-policy-action-list"] [role="option"][data-value="hide"]')].map((o) => o.closest('[data-testid="ai-policy-row"]')!.getAttribute('data-category'));
    assert.deepEqual(hideOptions, ['spam', 'charity_scam']);
    // Bulk Hide is offered only in the spam group
    assert.equal(doc.querySelectorAll('[data-testid="ai-bulk-action-list"] [role="option"][data-value="hide"]').length, 1);
    assert.ok(doc.querySelector('[data-testid="ai-bulk"][data-group="spam"] [data-value="hide"]'));
  });

  it('a value that differs from the default stands out, shows the default and can be reset', () => {
    const doc = JSDOM.fragment(html(groups({ policies: { spam: { mode: 'enforce', threshold: 0.95 } }, initialOpen: ['spam'] })));
    const spam = doc.querySelector('[data-category="spam"]')!;
    assert.equal(spam.getAttribute('data-changed'), 'true');
    assert.ok(spam.querySelector('[data-testid="ai-policy-changed"]'));
    assert.deepEqual([...spam.querySelectorAll('[data-testid="ai-policy-default"]')].map((d) => d.getAttribute('data-field')), ['mode', 'threshold']);
    assert.ok(spam.querySelector('[data-testid="ai-policy-reset"]'));
    assert.equal(doc.querySelector('[data-category="charity_scam"]')!.getAttribute('data-changed'), 'false');
    assert.ok(doc.querySelector('[data-group="spam"] [data-testid="ai-policy-group-changed"]'));
  });

  it('the S-code is its own isolated chip, apart from the name, in en and ar', () => {
    for (const locale of ['en', 'ar'] as const) {
      const doc = JSDOM.fragment(html(groups({ initialOpen: ['safety'] }), locale));
      const row = doc.querySelector('[data-category="S13"]')!;
      const chip = row.querySelector('[data-testid="ai-policy-code"]')!;
      // Isolated from the name's direction (dir and unicode-bidi: isolate), with a tooltip saying what it is
      assert.equal(chip.getAttribute('dir'), 'ltr');
      assert.match(chip.className, /\[unicode-bidi:isolate\]/);
      assert.equal(chip.getAttribute('data-tip-help'), 'moderation.ai-category-code');
      assert.equal(chip.textContent, 'S13');
      // The name and the code sit in a flex row with a gap, never in one text run
      assert.match(chip.parentElement!.className, /\bgap-x-2\b/);
      assert.ok(!chip.parentElement!.firstElementChild!.textContent!.includes('S13'));
    }
  });

  it("each Default hint states that row's own default, never the group setter's wording", () => {
    const policies: Policies = { S13: { enabled: false, mode: 'enforce', threshold: 0.6, action: 'flag' }, S5: { action: 'none' }, religious_authenticity: { enabled: true } };
    for (const [locale, m] of [['en', en], ['ar', ar]] as const) {
      const doc = JSDOM.fragment(html(groups({ policies, initialOpen: ['safety', 'community'] }), locale));
      const hint = (category: string, field: string) => doc.querySelector(`[data-category="${category}"] [data-testid="ai-policy-default"][data-field="${field}"]`)!.textContent;
      const def = (value: string) => m.ai.defaultIs.replace('{value}', value);
      assert.equal(hint('S13', 'enabled'), def(m.ai.defaultOn));
      assert.equal(hint('S13', 'mode'), def(m.aiMode.shadow));
      assert.equal(hint('S13', 'action'), def(m.aiAction.none));
      assert.equal(hint('S5', 'action'), def(m.aiAction.flag));
      assert.equal(hint('religious_authenticity', 'enabled'), def(m.ai.defaultOff));
      const all = [...doc.querySelectorAll('[data-testid="ai-policy-default"]')].map((d) => d.textContent!);
      assert.ok(all.length >= 5);
      for (const text of all) assert.ok(!text.includes(m.ai.bulkOn) && !text.includes(m.ai.bulkOff), text);
    }
  });

  it('read only: no bulk setter and no reset', () => {
    const doc = JSDOM.fragment(html(groups({ readOnly: true, policies: { S1: { enabled: false } }, initialOpen: ['safety'] })));
    assert.ok(!doc.querySelector('[data-testid="ai-bulk"]') && !doc.querySelector('[data-testid="ai-policy-reset"]'));
  });
});

describe('interacting', () => {
  let dom: JSDOM;
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLDetailsElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'HTMLInputElement', 'getComputedStyle'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
  });
  after(() => dom.window.close());

  async function mount(node: () => React.ReactElement) {
    const { createRoot } = await import('react-dom/client');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () => root.render(React.createElement(Provider, { locale: 'en', theme: 'dark' }, node())));
    const q = (sel: string) => container.querySelector<HTMLElement>(sel);
    const click = (sel: string) => React.act(async () => void q(sel)!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })));
    return { container, q, click, unmount: () => React.act(async () => root.unmount()) };
  }

  /** PolicyGroups with the form's state: patches are applied as SettingsForm applies them. */
  function Stateful({ log }: { log: Record<string, unknown>[] }) {
    const [policies, setPolicies] = React.useState<Policies>({});
    return React.createElement(PolicyGroups, {
      policies,
      readOnly: false,
      onChange: (patches) => {
        log.push(patches);
        setPolicies((p) => {
          const next = { ...p };
          for (const [c, patch] of Object.entries(patches)) next[c] = { ...p[c], ...patch };
          return next;
        });
      },
    });
  }

  it('groups expand and collapse, one at a time or all at once', async () => {
    const r = await mount(() => React.createElement(Stateful, { log: [] }));
    const isOpen = (key: string) => r.q(`[data-testid="ai-policy-group"][data-group="${key}"]`)!.getAttribute('data-open') === 'true';
    assert.ok(!isOpen('safety') && !r.q('[data-category="S1"]')?.offsetParent);
    await r.click('[data-testid="ai-groups-toggle-all"]');
    assert.ok(isOpen('safety') && isOpen('community') && isOpen('spam'));
    assert.equal(r.q('[data-testid="ai-groups-toggle-all"]')!.textContent, en.ai.collapseAll);
    await r.click('[data-testid="ai-groups-toggle-all"]');
    assert.ok(!isOpen('safety') && !isOpen('spam'));
    // One group by its header
    await React.act(async () => {
      const details = r.q('[data-group="spam"]') as HTMLDetailsElement;
      details.open = true;
      details.dispatchEvent(new dom.window.Event('toggle'));
    });
    assert.ok(isOpen('spam') && !isOpen('safety'));
    await r.unmount();
  });

  it('the bulk setter changes every category of the group and the summary follows', async () => {
    const log: Record<string, unknown>[] = [];
    const r = await mount(() => React.createElement(Stateful, { log }));
    await r.click('[data-testid="ai-groups-toggle-all"]');
    await r.click('[data-testid="ai-bulk"][data-group="safety"] [data-testid="ai-bulk-mode-list"] [role="option"][data-value="enforce"]');
    assert.equal(log.length, 1);
    assert.deepEqual(Object.keys(log[0]!), Object.keys(LLAMA_GUARD_CATEGORIES));
    assert.ok(Object.values(log[0]!).every((p) => (p as { mode: string }).mode === 'enforce'));
    const state = r.q('[data-group="safety"] [data-testid="ai-policy-group-state"]')!.textContent!;
    assert.ok(state.includes(en.aiMode.enforce), state);
    assert.ok(r.q('[data-group="safety"] [data-testid="ai-policy-group-changed"]')!.textContent!.includes('14'));
    // Turning the group off
    await r.click('[data-testid="ai-bulk"][data-group="community"] [data-testid="ai-bulk-enabled-list"] [role="option"][data-value="off"]');
    assert.equal(r.q('[data-group="community"] [data-testid="ai-policy-group-state"]')!.textContent, en.ai.groupAllOff);
    // Reset puts a category back to its default
    await r.click('[data-category="S1"] [data-testid="ai-policy-reset"]');
    assert.equal(r.q('[data-category="S1"]')!.getAttribute('data-changed'), 'false');
    await r.unmount();
  });

  it('Restore shows the hidden item again in one click', async () => {
    const calls: string[] = [];
    routerCalls.splice(0);
    const r = await mount(() => React.createElement(RestoreButton, { signalId: 'sig_12345678', restoreItem: async (id: string) => (calls.push(id), { ok: true }) }));
    await r.click('[data-testid="ai-row-restore"]');
    assert.deepEqual(calls, ['sig_12345678']);
    assert.ok(r.q('[data-testid="ai-row-restored"]')!.textContent!.includes(en.ai.restoredRow));
    assert.ok(routerCalls.includes('refresh'));
    await r.unmount();
  });

  it('a failed Restore says so and can be tried again', async () => {
    const r = await mount(() => React.createElement(RestoreButton, { signalId: 'sig_1', restoreItem: async () => ({ ok: false, status: 500 }) }));
    await r.click('[data-testid="ai-row-restore"]');
    assert.ok(r.container.textContent!.includes(en.ai.actionFailed) && r.q('[data-testid="ai-row-restore"]'));
    await r.unmount();
  });
});

describe('signals list on phones (stacked cards)', () => {
  const signal = (id: string, extra: Partial<ModerationSignal>): ModerationSignal => ({
    id, subject_type: 'comment', subject_id: `c-${id}`, parent_id: 'v1', surface: 'video_comment', author_id: 'u1', channel_id: null, language: 'en',
    categories: {}, top_category: 'spam', top_score: 0.97, models: 'm', prompt_version: 'p', decision: 'hide', skip_reason: null, priority: 1,
    review_status: 'pending', reviewer_id: null, reviewer_decision: null, reviewed_at: null, translation: null, created_at: '2026-12-15T12:00:00.000Z', ...extra,
  });
  const signals = [
    signal('hidden-1', { translation: 'Send money to this account for the orphans' }),
    signal('flag-1', { decision: 'flag', top_category: 'harassment', top_score: 0.82, language: 'ar' }),
    signal('restored-1', { handled_action: 'restore' }),
  ];
  const cards = (locale: 'en' | 'ar') =>
    JSDOM.fragment(
      html(
        React.createElement(SignalCards, {
          signals,
          t: createTranslator(locale),
          locale,
          restore: (id: string) => React.createElement('button', { 'data-testid': 'ai-row-restore', 'data-for': id }),
        }),
        locale
      )
    );

  it('one card per signal, only below sm; the table only from sm up', () => {
    const doc = cards('en');
    const list = doc.querySelector('[data-testid="ai-cards"]')!;
    assert.match(list.className, /\bsm:hidden\b/);
    assert.equal(doc.querySelectorAll('[data-testid="ai-card"]').length, 3);
    const page = readFileSync(join(__dirname, '../src/app/(protected)/moderation/ai/page.tsx'), 'utf8');
    assert.match(page, /className="relative hidden sm:block [^"]*overflow-x-auto"[\s\S]{0,80}data-testid="ai-table"/);
  });

  it('category and score, then decision and language, then the excerpt and time, then the buttons', () => {
    for (const [locale, m] of [['en', en], ['ar', ar]] as const) {
      const card = cards(locale).querySelector('[data-signal-id="flag-1"]')!;
      const [first, second] = [...card.children];
      assert.ok(first!.textContent!.includes(m.aiCategory.harassment) && card.querySelector('[data-testid="ai-card-score"]')!.textContent!.length > 0);
      assert.ok(second!.textContent!.includes(m.aiDecision.flag) && second!.textContent!.includes(m.aiLanguage.ar));
      assert.ok(card.querySelector('time, [datetime]') || card.textContent!.includes(m.aiSurface.video_comment));
      assert.equal(card.lastElementChild!.querySelector('[data-testid="ai-card-review"]')!.getAttribute('href'), '/moderation/ai/flag-1');
      assert.match(card.querySelector('[data-testid="ai-card-review"]')!.className, /\bw-full\b/);
    }
    const hidden = cards('en').querySelector('[data-signal-id="hidden-1"]')!;
    assert.equal(hidden.querySelector('[data-testid="ai-card-excerpt"]')!.textContent, 'Send money to this account for the orphans');
    assert.ok(hidden.querySelector('[data-testid="ai-row-auto-hidden"]'));
  });

  it('Restore only on what the AI hid and nobody restored yet, inside the card', () => {
    const doc = cards('ar');
    assert.deepEqual([...doc.querySelectorAll('[data-testid="ai-row-restore"]')].map((b) => b.getAttribute('data-for')), ['hidden-1']);
    assert.ok(doc.querySelector('[data-signal-id="hidden-1"] [data-testid="ai-row-restore"]'));
  });

  it('the full-width Restore spans the card', () => {
    const doc = JSDOM.fragment(html(React.createElement(RestoreButton, { signalId: 'abc', restoreItem: async () => ({ ok: true }), fullWidth: true })));
    assert.match(doc.querySelector('[data-testid="ai-row-restore"]')!.className, /\bw-full\b/);
  });
});
