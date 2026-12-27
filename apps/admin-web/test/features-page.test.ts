/**
 * The Features page (wiki AUN-FEATURES §3, O39): grouping and search, the notes under a row, when a
 * switch asks first, the two-admins conflict, locks, the nav item, and the rendered rows in en and ar.
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import * as React from 'react';
import { FEATURE_GROUPS, FEATURE_GROUP_TEXT, FEATURE_REGISTRY, FEATURE_SETUP_NOTES, featureDefinition, type FeatureKey } from '@al-ummah/shared-types';
import type { FeatureItem } from '../src/lib/api/features';
import {
  applyConflict,
  applyWrite,
  preconditionText,
  sentencePart,
  confirmContent,
  featureNotes,
  featureSettings,
  filterCounts,
  foldSearch,
  groupAnchor,
  groupFeatures,
  groupOverview,
  linkedFeature,
  matchesFilter,
  needsAttention,
  settingForHref,
  lockReason,
  needsConfirm,
  offCount,
  switchWords,
} from '../src/lib/features/page-model';
import { clearDecidedNotices } from '../src/lib/features/page-model';
import { readFeatureHistory, readFeatureList, readFeatureWrite, visibleUpdate } from '@al-ummah/shared-types';
import { featureSettingId, getRelatedSettings } from '../src/lib/settings-relations';
import { NAV_ITEMS, groupedItems, visibleItems, type NavAccess } from '../src/components/shell/nav-model';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { FeaturesView } from '../src/components/features/FeaturesView';
import { FeatureStatusLine } from '../src/components/features/FeatureStatusLine';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

// tsx compiles the components' JSX in classic mode (tsconfig jsx: preserve): they read the global React
(globalThis as unknown as { React: unknown }).React = React;

function item(key: FeatureKey, patch: Partial<FeatureItem> = {}): FeatureItem {
  const def = featureDefinition(key);
  return {
    key,
    enabled: def.default,
    effective: def.default,
    blockedBy: [],
    ready: true,
    setupNote: null,
    envOverride: false,
    parked: 0,
    version: 0,
    updatedAt: null,
    updatedBy: null,
    canToggle: true,
    ...patch,
  };
}

const all = (patch: (k: FeatureKey) => Partial<FeatureItem> = () => ({})) => FEATURE_REGISTRY.map((d) => item(d.key, patch(d.key)));

describe('Features page model: grouping and search', () => {
  it('keeps registry order inside each group and the groups in FEATURE_GROUPS order', () => {
    const groups = groupFeatures(all());
    assert.deepEqual(groups.map((g) => g.id), [...FEATURE_GROUPS]);
    assert.deepEqual(groups.flatMap((g) => g.rows.map((r) => r.item.key)), FEATURE_GROUPS.flatMap((g) => FEATURE_REGISTRY.filter((d) => d.group === g).map((d) => d.key)));
    assert.equal(groups.reduce((n, g) => n + g.rows.length, 0), FEATURE_REGISTRY.length);
  });

  it('searches the name and the help text in the page language, every word, and drops empty groups', () => {
    assert.deepEqual(groupFeatures(all(), 'youtube').flatMap((g) => g.rows.map((r) => r.item.key)), ['youtubeImport']);
    // Help text, not only names: "footer" is only in the newsletter's help
    assert.deepEqual(groupFeatures(all(), 'footer').flatMap((g) => g.rows.map((r) => r.item.key)).includes('newsletter'), true);
    // The row's own line too: "countdown" is in Video premieres' line
    assert.deepEqual(groupFeatures(all(), 'countdown').map((g) => g.id), ['live']);
    assert.deepEqual(groupFeatures(all(), 'رفع', 'ar').flatMap((g) => g.rows.map((r) => r.item.key)).includes('upload'), true);
    // Arabic letter variants fold: «الاستيراد» finds «الاستيراد» written with a plain alef
    assert.equal(foldSearch('أُوقفت'), foldSearch('اوقفت'));
    assert.deepEqual(groupFeatures(all(), 'zzz-nothing'), []);
    // English words don't match the Arabic page's text
    assert.deepEqual(groupFeatures(all(), 'uploads', 'ar'), []);
  });
});

describe('Features page model: groups, filters and what needs attention', () => {
  const pending = { requestId: 'wfr_1', enabled: false };
  // Two on with work to do, one waiting for approval, one off by the environment; the rest at their defaults
  const list = all((k) =>
    k === 'youtubeImport' ? { effective: false, blockedBy: ['upload'] }
    : k === 'live' ? { ready: false, pending }
    : k === 'upload' ? { enabled: false, effective: false }
    : k === 'aiCategorySuggest' ? { envOverride: true, effective: false, ready: false }
    : {},
  );

  it('every group has a name and a line in both languages, two to eight features, and an anchor no feature has', () => {
    assert.deepEqual(Object.keys(FEATURE_GROUP_TEXT).sort(), [...FEATURE_GROUPS].sort());
    for (const g of FEATURE_GROUPS) {
      const { name, covers } = FEATURE_GROUP_TEXT[g];
      for (const text of [name.en, name.ar, covers.en, covers.ar]) assert.ok(text.trim(), g);
      const n = FEATURE_REGISTRY.filter((d) => d.group === g).length;
      assert.ok(n >= 2 && n <= 8, `${g} has ${n}`);
      assert.ok(!FEATURE_REGISTRY.some((d) => d.key === groupAnchor(g)));
    }
  });

  it('needs attention: on but waiting for a switch or setup, or waiting for approval; never a feature that is simply off', () => {
    assert.equal(needsAttention(item('youtubeImport', { effective: false, blockedBy: ['upload'] })), true);
    assert.equal(needsAttention(item('live', { ready: false })), true);
    assert.equal(needsAttention(item('live', { pending })), true);
    assert.equal(needsAttention(item('live')), false);
    assert.equal(needsAttention(item('shortsSuggest', { enabled: false, effective: false, ready: false, blockedBy: ['shortsExtract'] })), false);
    // Operations switched it off on purpose: nothing to do on this page
    assert.equal(needsAttention(item('aiCategorySuggest', { envOverride: true, effective: false, ready: false })), false);
  });

  it('counts each group and each filter from the same rules, and On and Off add up to All', () => {
    const overview = groupOverview(list);
    assert.deepEqual(overview.map((g) => g.id), [...FEATURE_GROUPS]);
    assert.deepEqual(overview.find((g) => g.id === 'uploads'), { id: 'uploads', on: 1, total: 3, attention: 1 });
    const counts = filterCounts(list);
    assert.equal(counts.all, FEATURE_REGISTRY.length);
    assert.equal(counts.on + counts.off, counts.all);
    assert.equal(counts.off, offCount(list));
    assert.equal(counts.attention, 2);
    assert.equal(overview.reduce((n, g) => n + g.attention, 0), counts.attention);
  });

  it('a filter and a search narrow together, and the counts follow the search', () => {
    const keys = (q: string, f: 'all' | 'on' | 'off' | 'attention') => groupFeatures(list, q, 'en', f).flatMap((g) => g.rows.map((r) => r.item.key));
    assert.deepEqual(keys('', 'attention'), ['youtubeImport', 'live']);
    assert.deepEqual(keys('youtube', 'attention'), ['youtubeImport']);
    assert.deepEqual(keys('youtube', 'on'), []);
    assert.deepEqual(filterCounts(list, 'youtube'), { all: 1, on: 0, off: 1, attention: 1 });
    assert.ok(list.every((i) => matchesFilter(i, 'all') && matchesFilter(i, 'on') !== matchesFilter(i, 'off')));
  });

  it('held rows stay after a change, whatever the filter says', () => {
    const after = applyWrite(list, 'upload', true, 1, null, null);
    assert.deepEqual(groupFeatures(after, '', 'en', 'attention').flatMap((g) => g.rows.map((r) => r.item.key)), ['live']);
    const held = new Set<FeatureKey>(['youtubeImport', 'live']);
    assert.deepEqual(groupFeatures(after, '', 'en', 'attention', held).flatMap((g) => g.rows.map((r) => r.item.key)), ['youtubeImport', 'live']);
  });

  it('a deep link names a feature on the page; groups, unknown names and Object keys are not features', () => {
    assert.equal(linkedFeature('captionsTranscribe', list), 'captionsTranscribe');
    for (const anchor of [null, '', groupAnchor('live'), 'constructor', 'gone']) assert.equal(linkedFeature(anchor, list), null, String(anchor));
    assert.equal(linkedFeature('upload', [item('live')]), null, 'not in this list');
  });

  it('one line per feature: short, no full stop, both languages, never the help text again', () => {
    for (const d of FEATURE_REGISTRY) {
      for (const lang of ['en', 'ar'] as const) {
        assert.ok(d.line[lang].length >= 5 && d.line[lang].length <= 75, `${d.key} ${lang}: ${d.line[lang].length}`);
        assert.doesNotMatch(d.line[lang], /[.。]$/, d.key);
        assert.notEqual(d.line[lang], d.help[lang]);
      }
      assert.doesNotMatch(d.line.en, /['"]/, d.key);
      assert.doesNotMatch(d.line.ar, /[A-Za-z0-9·]|فيديو/, d.key);
    }
  });
});

describe('Features page: settings links', () => {
  it('every "Open settings" and "Set it up" link is a registered settings section', () => {
    for (const d of FEATURE_REGISTRY) {
      if (d.settingsHref) assert.ok(settingForHref(d.settingsHref), `${d.key}: ${d.settingsHref}`);
      if (d.setupHref) {
        assert.ok(settingForHref(d.setupHref), `${d.key}: ${d.setupHref}`);
        assert.ok(FEATURE_SETUP_NOTES[d.key], `${d.key}: a set-up link with nothing to set up`);
      }
    }
    assert.equal(settingForHref(undefined), null);
    assert.equal(settingForHref('/tiers#nowhere'), null);
  });

  it('a feature with a settings page is related to it, both ways', () => {
    for (const d of FEATURE_REGISTRY) {
      const target = settingForHref(d.settingsHref);
      if (!target) continue;
      const id = featureSettingId(d.key);
      assert.ok(id, `${d.key} has no entry in settings-relations`);
      assert.ok(getRelatedSettings(id).some((r) => r.target.id === target.id), `${d.key} → ${target.id}`);
      assert.ok(getRelatedSettings(target.id).some((r) => r.target.id === id), `${target.id} → ${d.key}`);
    }
  });

  it('no link to the jobs actions card while the live dashboard that holds it is off', () => {
    assert.equal(featureSettings(item('jobsDashboardActions', { blockedBy: ['jobsDashboard'] })), null);
    assert.equal(featureSettings(item('jobsDashboardActions'))?.id, 'operations-jobs-actions');
    assert.equal(featureSettings(item('qibla')), null);
  });
});

describe('Features page model: state words and notes', () => {
  it('says On, Off, Paused (on but waiting for what it needs) or Off here (environment override)', () => {
    assert.equal(switchWords(item('upload')), 'on');
    assert.equal(switchWords(item('upload', { enabled: false, effective: false })), 'off');
    assert.equal(switchWords(item('youtubeImport', { effective: false, blockedBy: ['upload'] })), 'waiting');
    assert.equal(switchWords(item('aiCategorySuggest', { envOverride: true, effective: false })), 'envOff');
  });

  it('lists "Off while Uploads is off", needs setup with its link, the environment override and parked jobs', () => {
    assert.deepEqual(featureNotes(item('youtubeImport', { effective: false, blockedBy: ['upload'] }), 'en'), [{ kind: 'blocked', by: ['upload'] }]);
    // Switched off itself: it doesn't "come back by itself", it needs the other one first
    assert.deepEqual(featureNotes(item('shortsSuggest', { enabled: false, effective: false, blockedBy: ['shortsExtract'] }), 'en'), [{ kind: 'needsFirst', by: ['shortsExtract'] }]);
    const setup = featureNotes(item('youtubeImport', { ready: false, setupNote: { en: 'no Google client yet', ar: 'لم يُضف عميل Google بعد' } }), 'ar');
    assert.deepEqual(setup, [{ kind: 'needsSetup', note: 'لم يُضف عميل Google بعد', href: featureDefinition('youtubeImport').setupHref ?? null }]);
    // Switched off: no "needs setup" (it says what is wrong only while it should be working)
    assert.deepEqual(featureNotes(item('youtubeImport', { enabled: false, effective: false, ready: false }), 'en'), []);
    assert.deepEqual(featureNotes(item('aiCategorySuggest', { envOverride: true }), 'en'), [{ kind: 'envOverride' }]);
    assert.deepEqual(featureNotes(item('socialAutopost', { enabled: false, effective: false, parked: 1200 }), 'en'), [{ kind: 'parked', count: 1200 }]);
  });

  it('counts what is off for people right now', () => {
    assert.equal(offCount(all((k) => (k === 'upload' ? { enabled: false, effective: false } : {}))), FEATURE_REGISTRY.filter((d) => !d.default).length + 1);
  });
});

describe('Features page model: acting', () => {
  it('asks first only in the directions the entry\'s confirm covers', () => {
    assert.equal(needsConfirm({ confirm: 'both' }, true), true);
    assert.equal(needsConfirm({ confirm: 'both' }, false), true);
    assert.equal(needsConfirm({ confirm: 'off' }, false), true);
    assert.equal(needsConfirm({ confirm: 'off' }, true), false);
    assert.equal(needsConfirm({ confirm: 'on' }, true), true);
    assert.equal(needsConfirm({ confirm: 'on' }, false), false);
    assert.equal(needsConfirm({ confirm: 'never' }, false), false);
    // The registry's own entries: Tier requests asks before off, acts at once on
    assert.equal(needsConfirm(featureDefinition('tierRequests'), false), true);
    assert.equal(needsConfirm(featureDefinition('tierRequests'), true), false);
    assert.equal(needsConfirm(featureDefinition('captionsTranslate'), false), false);
  });

  it('lists the dependants that go off with it, and the owner decision for caption downloads', () => {
    const off = confirmContent('upload', false);
    assert.ok(off.dependants.includes('youtubeImport') && off.dependants.includes('audioTracks'));
    assert.deepEqual(confirmContent('upload', true).dependants, []);
    assert.equal(confirmContent('viewerCaptionDownload', true).ownerDecision, true);
    assert.equal(confirmContent('upload', false).ownerDecision, false);
  });

  it('locks the environment override, super-admin-only rows for admins, and everything for read-only roles', () => {
    assert.equal(lockReason(item('upload', { canToggle: true }), true), null);
    assert.equal(lockReason(item('upload', { canToggle: false }), true), 'superAdminOnly');
    assert.equal(lockReason(item('aiCategorySuggest', { canToggle: false, envOverride: true }), true), 'envOverride');
    assert.equal(lockReason(item('captionsTranslate', { canToggle: false }), false), 'readOnly');
  });

  it('a conflict takes the stored value and version admin-api sends (409 current) and keeps the rest of the row', () => {
    const list = all();
    const before = list.find((i) => i.key === 'upload')!;
    const items = applyConflict(list, 'upload', { enabled: false, version: 4 });
    const row = items.find((i) => i.key === 'upload')!;
    assert.equal(row.version, 4);
    assert.equal(row.enabled, false);
    assert.equal(row.updatedAt, before.updatedAt, 'who and when come with the reload');
    assert.equal(items.find((i) => i.key === 'youtubeImport')!.effective, false, 'what needs it follows at once');
    assert.deepEqual(applyConflict(list, 'upload', null), list, 'no current: the reload does it all');
  });

  it('a setup note from admin-api loses its own full stop inside our sentence (never "budget..")', () => {
    assert.equal(sentencePart('Needs a monthly translation budget.'), 'Needs a monthly translation budget');
    assert.equal(sentencePart('يحتاج إلى ميزانية شهرية للترجمة.'), 'يحتاج إلى ميزانية شهرية للترجمة');
    assert.equal(sentencePart('  '), null);
    const notes = featureNotes(item('youtubeImport', { ready: false, setupNote: { en: 'No Google client yet.', ar: 'لم يُضف عميل Google بعد.' } }), 'en');
    assert.deepEqual(notes.find((n) => n.kind === 'needsSetup'), { kind: 'needsSetup', note: 'No Google client yet', href: '/platform-settings/integrations#youtube-import' });
  });

  it('the precondition sentence is the reason in the page language, else the page\'s own fallback, never the bare server text', () => {
    const reason = { en: 'Creator support can’t be switched on yet.', ar: 'لا يمكن تشغيل دعم صنّاع المحتوى بعد.' };
    assert.equal(preconditionText(reason, 'ar', 'fallback'), reason.ar);
    assert.equal(preconditionText(reason, 'en', 'fallback'), reason.en);
    assert.equal(preconditionText(null, 'ar', ar.features.preconditionFallback), 'لا يمكن تشغيل هذه الميزة بعد. راجع إعدادها ثم حاول مرة أخرى.');
  });

  it('a write recomputes what waits for it: Uploads off pauses Move from YouTube and Extra audio tracks', () => {
    const after = applyWrite(all(), 'upload', false, 1, { id: 'me', name: 'Me' }, '2026-11-22T15:40:00Z');
    const yt = after.find((i) => i.key === 'youtubeImport')!;
    assert.deepEqual(yt.blockedBy, ['upload']);
    assert.equal(yt.effective, false);
    assert.equal(yt.enabled, true, 'the dependant keeps its stored value');
    assert.equal(after.find((i) => i.key === 'upload')!.updatedBy?.name, 'Me');
    const back = applyWrite(after, 'upload', true, 2, null, '2026-11-22T15:41:00Z');
    assert.equal(back.find((i) => i.key === 'youtubeImport')!.effective, true);
  });
});

describe('Features nav item', () => {
  const moderator: NavAccess = { contact: false, processing: false, errors: false, manageUsers: false, staleUploads: false, media: false, ops: false };
  it('is in the Site group, for every admin role, never in the review-only shell', () => {
    const navItem = NAV_ITEMS.find((i) => i.href === '/features');
    assert.ok(navItem);
    assert.equal(navItem.group, 'site');
    assert.equal(navItem.label, 'nav.features');
    assert.ok(visibleItems(moderator).some((i) => i.href === '/features'));
    assert.ok(groupedItems(moderator).find((g) => g.id === 'site')!.items.some((i) => i.href === '/features'));
    assert.ok(!visibleItems({ ...moderator, reviewOnly: true }).some((i) => i.href === '/features'));
    assert.equal(en.nav.features, 'Features');
    assert.equal(ar.nav.features, 'الميزات');
  });
});

describe('Features page render', () => {
  const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
  const render = (items: FeatureItem[], locale = 'en', canManage = true) =>
    renderToStaticMarkup(React.createElement(Provider, { locale, theme: 'dark' }, React.createElement(FeaturesView, { initial: items, canManage, me: { id: 'me', name: 'Me' }, actions: { setFeature: async () => ({ ok: true as const, data: { previous: true, enabled: true, version: 1 } }), featureHistory: async () => ({ entries: [], nextCursor: null, needsReload: false }) } })) as never);

  it('renders known switches from a newer API and offers the existing reload bar', () => {
    const { items, needsReload } = readFeatureList({ result: { items: [
      item('upload'),
      { ...item('youtubeImport', { effective: false }), blockedBy: ['upload', 'futureFeature'] },
      { ...item('upload'), key: 'futureFeature' },
    ] } });
    assert.deepEqual(groupFeatures(items).flatMap((group) => group.rows.map((row) => row.item.key)), ['upload', 'youtubeImport']);
    assert.deepEqual(items[1].blockedBy, ['upload']);
    assert.match(render(items), /Off while Uploads is off\./);
    assert.equal(needsReload, true);
    assert.equal(visibleUpdate('loaded', 'loaded', null, 0, needsReload), 'loaded');
    assert.equal(visibleUpdate('loaded', null, null, 0, needsReload), 'loaded');
    assert.equal(visibleUpdate('loaded', 'loaded', { version: 'loaded', until: 30 }, 0, needsReload), null);
    assert.equal(visibleUpdate('loaded', 'new', { version: 'loaded', until: 30 }, 0, needsReload), 'new');
    assert.deepEqual(readFeatureList({ result: { items: [item('upload')] } }), { items: [item('upload')], needsReload: false });
  });

  it('flags a new dependency even if every switch row is known', () => {
    const { items, needsReload } = readFeatureList({ result: { items: [
      { ...item('youtubeImport', { enabled: true, effective: false }), blockedBy: ['futureFeature'] },
    ] } });
    assert.equal(needsReload, true);
    assert.deepEqual(items[0].blockedBy, []);
    assert.equal(switchWords(items[0]), 'waiting');
  });

  it('keeps history entries without a key and drops any with an unknown key', () => {
    const entry = { oldEnabled: false, newEnabled: true, actor: { id: 'me', name: 'Me' }, source: 'features_page', createdAt: '2026-12-13T14:49:00Z' };
    const page = readFeatureHistory({ result: { items: [
      { ...entry, id: 'legacy' },
      { ...entry, id: 'known', key: 'upload' },
      { ...entry, id: 'future', key: 'futureFeature' },
    ], nextCursor: '123' } });
    assert.deepEqual(page.entries.map((entry) => entry.id), ['legacy', 'known']);
    assert.equal(page.needsReload, true);
    assert.equal(page.nextCursor, '123');
  });

  it('shows every row with its help text, a switch and its state in words', () => {
    const html = render(all());
    assert.equal((html.match(/data-testid="feature-row"/g) ?? []).length, FEATURE_REGISTRY.length);
    assert.equal((html.match(/role="switch"/g) ?? []).length, FEATURE_REGISTRY.length);
    assert.match(html, /Switch features on or off for everyone\. Changes reach every app within 2 minutes\./);
    assert.ok(html.includes(featureDefinition('upload').help.en));
    assert.match(html, /data-testid="feature-status">Default</);
  });

  it('says who changed it, the dependency note and the read-only line', () => {
    const items = all((k) =>
      k === 'upload' ? { enabled: false, effective: false, updatedBy: { id: 'u', name: 'Fatima Rahman' }, updatedAt: '2026-11-22T15:28:00Z' } : k === 'youtubeImport' ? { effective: false, blockedBy: ['upload'] } : {},
    );
    const html = render(items);
    assert.match(html, /Changed by <bdi>Fatima Rahman<\/bdi>, (?:<span class="aun-tip[^>]*>)?<time/);
    assert.match(html, /Off while Uploads is off\./);
    assert.doesNotMatch(html, /data-testid="features-read-only"/);
    const ro = render(all((k) => ({ canToggle: false, ...(k === 'upload' ? {} : {}) })), 'en', false);
    assert.match(ro, /data-testid="features-read-only"/);
    assert.equal((ro.match(/role="switch"[^>]*disabled=""|disabled=""[^>]*role="switch"/g) ?? []).length, FEATURE_REGISTRY.length);
  });

  it('a change by an account with no name (admin-api sends name: null) says "an admin", never an empty name', () => {
    const items = all((k) => (k === 'newsletter' ? { updatedBy: { id: 'u', name: null }, updatedAt: '2026-11-22T15:28:00Z' } : {}));
    assert.match(render(items), /Changed by <bdi>an admin<\/bdi>, (?:<span class="aun-tip[^>]*>)?<time/);
    assert.match(render(items, 'ar'), /<bdi>أحد المشرفين<\/bdi>، (?:<span class="aun-tip[^>]*>)?<time/);
  });

  it('Arabic: right words, «،» in the status line, never «·»', () => {
    const html = render(all((k) => (k === 'newsletter' ? { updatedBy: { id: 'u', name: 'Yusuf Ali' }, updatedAt: '2026-11-22T15:28:00Z' } : {})), 'ar');
    assert.match(html, /الميزات/);
    assert.match(html, /آخر تغيير بواسطة <bdi>Yusuf Ali<\/bdi>، (?:<span class="aun-tip[^>]*>)?<time/);
    assert.doesNotMatch(html, /·/);
    const line = renderToStaticMarkup(React.createElement(Provider, { locale: 'ar', theme: 'dark' }, React.createElement(FeatureStatusLine, { featureKey: 'captionsTranscribe', item: { effective: true } })) as never);
    assert.match(line, /«التفريغ النصي» مفعّلة<span[^>]*>،<\/span>/, 'the comma touches the word before it');
    assert.match(line, /href="\/features#captionsTranscribe"/);
  });
});

describe('Features messages', () => {
  it('uses typographic quotes and apostrophes in English, and Arabic digits only in Arabic', () => {
    const walk = (o: unknown, out: string[] = []): string[] => {
      if (typeof o === 'string') out.push(o);
      else if (o && typeof o === 'object') for (const v of Object.values(o)) walk(v, out);
      return out;
    };
    for (const s of walk(en.features)) assert.doesNotMatch(s, /['"]/, s);
    for (const s of walk(ar.features)) {
      assert.doesNotMatch(s, /[0-9]/, s);
      assert.doesNotMatch(s, /·/, s);
    }
  });
});

describe('a switch change sent for approval (AUN-WORKFLOWS WF-9)', () => {
  it('reads admin-api’s 202 as waiting, and a 200 (direct, or applied by the workflow at once) as done', () => {
    const sent = { enabled: true, expectedVersion: 2 };
    assert.deepEqual(readFeatureWrite({ success: true, result: { status: 'pending_approval', request: { id: 'wfr_1' } } }, sent), { ok: false, kind: 'pending', requestId: 'wfr_1', enabled: true });
    assert.deepEqual(readFeatureWrite({ success: true, result: { previous: false, enabled: true, version: 3 } }, sent), { ok: true, data: { previous: false, enabled: true, version: 3 } });
    assert.deepEqual(readFeatureWrite({ success: true, result: { status: 'applied', request: { id: 'wfr_3' } } }, sent), { ok: true, data: { previous: false, enabled: true, version: 3 } });
  });
});

describe('a decided change clears its notice (AUN-WORKFLOWS WF-9)', () => {
  it('drops a "Sent for approval" notice once its row has no change waiting, and keeps everything else', () => {
    type M = { kind: string };
    const messages: Partial<Record<FeatureKey, M>> = { newsletter: { kind: 'pending' }, live: { kind: 'pending' }, upload: { kind: 'error' } };
    const items = [
      { key: 'newsletter' as FeatureKey, pending: null },
      { key: 'live' as FeatureKey, pending: { requestId: 'wfr_1', enabled: false } },
      { key: 'upload' as FeatureKey, pending: null },
    ];
    assert.deepEqual(Object.keys(clearDecidedNotices(messages, items)).sort(), ['live', 'upload']);
    const still = { live: { kind: 'pending' } } as Partial<Record<FeatureKey, M>>;
    assert.equal(clearDecidedNotices(still, items), still, 'same object when nothing is decided');
  });
});
