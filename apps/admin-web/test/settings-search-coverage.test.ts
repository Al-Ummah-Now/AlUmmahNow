/**
 * Every setting in the admin can be found by the search (AUN-960), checked against the source itself:
 *  1. every form control is marked as a setting (`data-setting`), or says why it is not one;
 *  2. every mark has an entry in the catalogue, and every entry a mark on the page it opens;
 *  3. every entry has its name and place in English and Arabic;
 *  4. whoever finds a setting may open its page, and the review-only role finds only what it can open.
 * A new switch, number or field therefore fails here until it can be searched for.
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { FEATURE_KEYS } from '@al-ummah/shared-types';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { readFocusAnchor, settingHref } from '../src/components/settings/anchor';
import { NAV_ITEMS, SUB_PAGES, visibleItems, visibleSubPages, type NavAccess } from '../src/components/shell/nav-model';
import { navAccessFor } from '../src/lib/nav-access-for';
import { SETTINGS_REGISTRY, canAccessSetting, type SettingId } from '../src/lib/settings-relations';
import { buildSettingsIndex, entryAccess, searchText, sectionPlace, settingAnchor } from '../src/lib/settings-search/build';
import { NOT_SETTINGS, SETTINGS_CATALOG, type SearchText } from '../src/lib/settings-search/catalog';
import { reachable, readSource, sourceFiles } from './support/setting-controls';

const SRC = join(__dirname, '../src');
const PAGES = join(SRC, 'app/(protected)');
const P = 'app/(protected)/';

/**
 * Files whose unmarked controls are not settings, how many there are, and why. The count is part of it: one more
 * control in such a file has to be looked at too.
 */
const FILTER = 'filters of a list or report';
const RECORD = 'fields of one record, which the search finds by its name';
const ONE_TIME = 'choices of one action, not kept as a setting';
const PART = 'the control itself: each place that uses it marks its own setting';
const NOT_A_SETTING: Readonly<Record<string, readonly [number, string]>> = {
  [`${P}analytics/web-vitals/page.tsx`]: [3, FILTER],
  [`${P}audit/AuditFilters.tsx`]: [8, FILTER],
  [`${P}auth-requests/page.tsx`]: [2, FILTER],
  [`${P}categories/CategoriesAdmin.tsx`]: [6, 'fields of one category; the list itself is an entry'],
  [`${P}category-suggestions/page.tsx`]: [1, FILTER],
  [`${P}channels/[id]/ChannelActions.tsx`]: [3, RECORD],
  [`${P}channels/[id]/ChannelHandleTools.tsx`]: [1, RECORD],
  [`${P}channels/[id]/ChannelTeamPanel.tsx`]: [3, RECORD],
  [`${P}channels/[id]/ChannelTransfer.tsx`]: [2, ONE_TIME],
  [`${P}channels/[id]/ScholarLabelDialog.tsx`]: [2, RECORD],
  [`${P}channels/[id]/TranscribeMissingPanel.tsx`]: [1, ONE_TIME],
  [`${P}contact/AssigneePicker.tsx`]: [1, RECORD],
  [`${P}contact/ContactFilterBar.tsx`]: [6, FILTER],
  [`${P}contact/ContactInbox.tsx`]: [1, 'picks rows of the list'],
  [`${P}contact/[id]/ContactActions.tsx`]: [4, RECORD],
  [`${P}costs/FixedCosts.tsx`]: [6, 'fields of one fixed cost; the list itself is an entry'],
  [`${P}discovery/DiscoveryAdmin.tsx`]: [11, 'one pin, one exclusion and the preview’s choices'],
  [`${P}discovery/EditPin.tsx`]: [4, 'fields of one pin'],
  [`${P}discovery/FeaturedSection.tsx`]: [7, 'fields of one pin or exclusion'],
  [`${P}errors/ErrorFilterBar.tsx`]: [9, FILTER],
  [`${P}errors/[id]/ErrorGroupActions.tsx`]: [1, RECORD],
  [`${P}media/HdrCheck.tsx`]: [2, 'picks rows of the list'],
  [`${P}media/TranscodeTroubleshooting.tsx`]: [3, FILTER],
  [`${P}media/backfill/FlipSection.tsx`]: [1, ONE_TIME],
  [`${P}media/backfill/NewRun.tsx`]: [6, ONE_TIME],
  [`${P}media/backfill/RetireSection.tsx`]: [1, ONE_TIME],
  [`${P}media/backfill/RunPanel.tsx`]: [5, 'the pace of one run, and its list’s filter'],
  [`${P}media/processing/ProcessingTable.tsx`]: [2, 'picks rows of the list'],
  [`${P}media/stale-uploads/StaleUploadsTable.tsx`]: [2, 'picks rows of the list'],
  [`${P}mobile-apps/PlayIntegrityKeyPanel.tsx`]: [1, 'the dialog the button of play-integrity-key.key opens'],
  [`${P}moderation/FilterBar.tsx`]: [5, FILTER],
  [`${P}moderation/ai/MissedPicker.tsx`]: [1, ONE_TIME],
  [`${P}moderation/ai/[id]/actions.tsx`]: [1, RECORD],
  [`${P}moderation/ai/settings/PolicyGroups.tsx`]: [3, 'sets a whole group at once; each category is an entry'],
  [`${P}moderation/csam/CsamAdmin.tsx`]: [1, 'the text of one report'],
  [`${P}moderation/csam/[id]/CaseActions.tsx`]: [5, RECORD],
  [`${P}moderation/reports/[id]/actions.tsx`]: [1, RECORD],
  [`${P}moderation/review/[id]/FlagAnswerButtons.tsx`]: [1, RECORD],
  [`${P}moderation/review/[id]/MissedFlags.tsx`]: [2, RECORD],
  [`${P}moderation/review/[id]/ReviewWorkspace.tsx`]: [2, RECORD],
  [`${P}moderation/review/kids/[id]/KidsCheckItem.tsx`]: [1, RECORD],
  [`${P}moderation/review/women/[id]/BlurVideo.tsx`]: [1, RECORD],
  [`${P}moderation/review/women/[id]/PlayBar.tsx`]: [1, 'the time of the video that plays'],
  [`${P}newsletter/NewsletterAdmin.tsx`]: [1, 'the text of one issue'],
  [`${P}newsletter/subscribers/page.tsx`]: [2, FILTER],
  [`${P}operations/abuse/page.tsx`]: [2, FILTER],
  [`${P}operations/shorts-jobs/page.tsx`]: [1, FILTER],
  [`${P}release-notes/ReleaseNotes.tsx`]: [5, 'one release’s notes, and the list’s filters'],
  [`${P}review-alerts/ReviewAlertsAdmin.tsx`]: [1, 'whose devices to show'],
  [`${P}settings/emails/[slug]/EmailTemplateEditor.tsx`]: [2, 'the text of one e-mail; each e-mail is an entry'],
  [`${P}site-theme/builder/ThemeEditor.tsx`]: [13, 'one theme being drawn; the library is an entry'],
  [`${P}site-theme/builder/ThemeLibrary.tsx`]: [2, 'one theme’s name and its import'],
  [`${P}site-theme/builder/fields.tsx`]: [14, 'one theme being drawn; the library is an entry'],
  [`${P}status/StatusAdmin.tsx`]: [9, RECORD],
  [`${P}status/StatusSubscriptions.tsx`]: [3, RECORD],
  [`${P}translations/components/TranslationEditor.tsx`]: [4, 'one text of the site, and the list’s filters'],
  [`${P}users/[id]/UserActions.tsx`]: [3, RECORD],
  [`${P}videos/[id]/VideoActions.tsx`]: [4, RECORD],
  [`${P}videos/duplicates/DuplicateAdminBoard.tsx`]: [3, FILTER],
  [`${P}videos/extensions.tsx`]: [1, RECORD],
  'components/CategorySuggestionsReview.tsx': [3, 'picks rows of the list'],
  'components/DateField.tsx': [2, PART],
  'components/EmailLanguageChoice.tsx': [1, PART],
  'components/FileButton.tsx': [1, PART],
  'components/ads/AdPlaces.tsx': [3, 'fields of one video or channel without ads'],
  'components/ads/CampaignForm.tsx': [12, 'fields of one campaign'],
  'components/ads/SponsorsTable.tsx': [5, 'fields of one sponsor'],
  'components/agents/AgentAccessControls.tsx': [2, RECORD],
  'components/agents/AgentBlocksView.tsx': [3, 'fields of one block; the list itself is an entry'],
  'components/app-config/DryRun.tsx': [3, 'the device a dry run pretends to be'],
  'components/auth-requests/UserAuthRequestsPanel.tsx': [5, RECORD],
  'components/content/FilterForm.tsx': [5, FILTER],
  'components/content/ThumbnailCropDialog.tsx': [1, RECORD],
  'components/content/actions.tsx': [2, ONE_TIME],
  'components/content/shorts-jobs.tsx': [2, FILTER],
  'components/creators/CaptionGrantControls.tsx': [4, RECORD],
  'components/creators/CreatorTierControl.tsx': [1, RECORD],
  'components/discovery/PinForm.tsx': [8, 'fields of one pin'],
  'components/features/FeatureSwitch.tsx': [1, PART],
  'components/features/FeaturesView.tsx': [1, FILTER],
  'components/forms/NumberField.tsx': [1, PART],
  'components/forms/SecretField.tsx': [2, PART],
  'components/help/HelpSearch.tsx': [1, 'the guide’s own search'],
  'components/invites/InviteActions.tsx': [2, RECORD],
  'components/invites/InviteForm.tsx': [10, 'fields of one invite; the list itself is an entry'],
  'components/invites/InviteVideoPickers.tsx': [1, RECORD],
  'components/jobs-dashboard/JobsList.tsx': [1, FILTER],
  'components/list/DataTable.tsx': [2, 'picks rows of the list'],
  'components/list/FiltersBar.tsx': [4, FILTER],
  'components/list/SortMenu.tsx': [1, FILTER],
  'components/list/TablePager.tsx': [1, FILTER],
  'components/live/LiveStreamingView.tsx': [6, 'one channel’s override, and the comparison’s dates'],
  'components/localized/LocalizedFieldPair.tsx': [2, PART],
  'components/localized/TranslateMissing.tsx': [2, ONE_TIME],
  'components/media/ProviderOrderEditor.tsx': [7, 'the editor inside media-providers.order and .channels'],
  'components/moderation/BulkAnswers.tsx': [2, 'picks rows of the list'],
  'components/payments/CompForm.tsx': [4, RECORD],
  'components/payments/PricesPanel.tsx': [5, 'fields of one price; the list itself is an entry'],
  'components/payments/SubscriptionActions.tsx': [6, RECORD],
  'components/search/Autocomplete.tsx': [1, PART],
  'components/settings/SettingsPage.tsx': [1, 'the hidden submit of a form'],
  'components/shell/CommandPalette.tsx': [1, 'the search itself'],
  'components/sites/SiteDomainsPanel.tsx': [1, RECORD],
  'components/sites/SitesView.tsx': [10, 'fields of one scholar site; the list itself is an entry'],
  'components/users/UsersTable.tsx': [3, 'picks rows of the list'],
  'components/workflows/RequestActions.tsx': [2, RECORD],
  'components/workflows/RequestSearch.tsx': [1, FILTER],
  'components/workflows/RuleEditor.tsx': [9, 'the editor of one approval rule; each rule is an entry'],
};

/** One result that covers several controls: how many, and why each does not need its own */
const ONE_RESULT: Readonly<Record<string, readonly [number, string]>> = {
  'rates.schedule': [4, 'one planned price: its date, rate, amount and note'],
  'mobile-apps-apple.bundleIds': [2, 'the list and the field that adds to it'],
  'mobile-apps-android.packages': [2, 'the list and the field that adds to it'],
  'ai-moderation-policies.*': [4, 'one row per category'],
  'csam-settings.webhook': [2, 'the address and the new secret, both only to copy'],
  'capacity-rules.*': [2, 'the limit and whether it is on, one row per rule'],
  'review-alerts-rota.rota': [4, 'the rota is a list of people; the words of its fields find it'],
  'quran.add': [2, 'the edition to add and its language'],
  'payments-providers.*.*': [2, 'the same field, as a list or as text'],
};

const source = readSource(SRC, sourceFiles(SRC));
const entries = SETTINGS_CATALOG.flatMap((section) => section.settings.map((entry) => ({ section, entry, anchor: settingAnchor(section, entry), place: sectionPlace(section) })));
const featureKeys = new Set<string>(FEATURE_KEYS);

const gaps = (part: string) => new RegExp(`^${part.split('*').map((text) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('.+')}$`);
/** `rate-limits.*` stands for any one part */
const fits = (pattern: string, anchor: string) => {
  const a = pattern.split('.');
  // An approval rule's own name has dots in it, so a last gap takes the rest
  const b = anchor.split('.');
  return (a.length === b.length || (a.length < b.length && a.at(-1) === '*')) && a.every((part, i) => (part.includes('*') ? gaps(part).test(b[i]!) : part === b[i]));
};

const pageFile = (route: string): string => {
  const exact = join(PAGES, route, 'page.tsx');
  if (existsSync(exact)) return exact;
  // Operations › Databases and its like share one page with the tab in the address
  const parent = join(PAGES, route, '..');
  const dynamic = ['[kind]', '[tab]', '[slug]'].map((d) => join(parent, d, 'page.tsx')).find(existsSync);
  assert.ok(dynamic, `no page for ${route}`);
  return dynamic;
};

const ROLES = ['super_admin', 'admin', 'moderator', 'senior_reviewer', 'content_reviewer'];

/** The sidebar and tab rules: the most specific page of the menu that holds the route decides */
function mayOpen(route: string, access: NavAccess): boolean {
  const areas = Object.entries(SUB_PAGES).flatMap(([area, pages]) => pages.map((page) => ({ href: page.href, open: visibleSubPages(area, access).some((v) => v.href === page.href) && visibleItems(access).some((i) => i.href === area) })));
  const items = NAV_ITEMS.map((i) => ({ href: i.href, open: visibleItems(access).some((v) => v.href === i.href) }));
  const holds = [...areas, ...items].filter((p) => route === p.href || route.startsWith(`${p.href}/`)).sort((a, b) => b.href.length - a.href.length);
  return holds.length > 0 && holds.filter((p) => p.href === holds[0]!.href).some((p) => p.open);
}

describe('settings search: every control is covered', () => {
  it('finds a setting for each form control, or a reason it is not one', () => {
    const open: Record<string, number[]> = {};
    for (const c of source.controls) if (!c.setting && !c.exempt) (open[c.file] ??= []).push(c.line);
    const problems: string[] = [];
    for (const [file, lines] of Object.entries(open)) {
      const known = NOT_A_SETTING[file];
      if (!known) problems.push(`${file}:${lines.join(',')} is not in the search: mark it with data-setting="<section>.<name>" and add it to src/lib/settings-search/catalog.ts`);
      else if (known[0] !== lines.length) problems.push(`${file} has ${lines.length} unmarked controls (lines ${lines.join(', ')}), not ${known[0]}: is the new one a setting?`);
    }
    for (const file of Object.keys(NOT_A_SETTING)) if (!open[file]) problems.push(`${file} no longer has unmarked controls: remove it from this test`);
    assert.deepEqual(problems, []);
  });

  it('one result never hides a second setting', () => {
    const shared = new Map<string, { setting: string; lines: number[] }>();
    for (const c of source.controls) {
      if (!c.setting || c.exempt) continue;
      const mark = `${c.file}:${c.markLine}`;
      if (!shared.has(mark)) shared.set(mark, { setting: c.setting, lines: [] });
      shared.get(mark)!.lines.push(c.line);
    }
    const several = [...shared].filter(([, m]) => m.lines.length > 1);
    assert.deepEqual(several.filter(([, m]) => ONE_RESULT[m.setting]?.[0] !== m.lines.length).map(([at, m]) => `${at} ${m.setting} covers the controls on lines ${m.lines.join(', ')}: mark each setting on its own`), []);
    assert.deepEqual(Object.keys(ONE_RESULT).filter((setting) => !several.some(([, m]) => m.setting === setting)), []);
  });

  it('an exempt control says why, and names a real setting when it is part of one', () => {
    const anchors = new Set(entries.map((e) => e.anchor));
    for (const c of source.controls.filter((x) => x.exempt !== null)) {
      assert.ok(c.exempt && c.exempt.length > 10, `${c.file}:${c.line} gives no reason`);
      const part = /^part of ([\w.-]+)/.exec(c.exempt)?.[1];
      if (part) assert.ok(anchors.has(part), `${c.file}:${c.line} is part of ${part}, which the search does not have`);
    }
  });

  it('every section of the settings registry is in the search, or holds nothing to set', () => {
    const covered = new Set(SETTINGS_CATALOG.map((s) => s.section).filter(Boolean));
    const missing = (Object.keys(SETTINGS_REGISTRY) as SettingId[]).filter((id) => !covered.has(id) && !NOT_SETTINGS[id] && !(SETTINGS_REGISTRY[id].route === '/features' && featureKeys.has(SETTINGS_REGISTRY[id].anchor)));
    assert.deepEqual(missing, []);
  });
});

describe('settings search: every entry is on its page', () => {
  it('every mark in the pages has an entry', () => {
    const anchors = entries.map((e) => e.anchor);
    // A pattern that is only a gap is a component passing its own `setting` on
    const lost = source.marks.filter((m) => m.pattern !== '*' && !anchors.some((a) => fits(m.pattern, a))).map((m) => `${m.file}:${m.line} ${m.pattern}`);
    assert.deepEqual(lost, []);
  });

  const loads = new Map<string, Set<string>>();

  it('every section has its id in a file its page loads', () => {
    const problems: string[] = [];
    for (const s of SETTINGS_CATALOG) {
      const { route, anchor } = sectionPlace(s);
      const text = [...reachable(pageFile(route), SRC)].filter((f) => f.endsWith('.tsx')).map((f) => readFileSync(f, 'utf8'));
      const written = [`id="${anchor}"`, `id={'${anchor}'}`, `settingAnchorId('${s.section}')`];
      if (!text.some((t) => written.some((w) => t.includes(w)))) problems.push(`#${anchor} is not in anything ${route} loads`);
    }
    assert.deepEqual(problems, []);
  });

  it('every entry is marked in a file its page loads', () => {
    const problems: string[] = [];
    for (const { entry, anchor, place } of entries) {
      const page = pageFile(place.route);
      if (!loads.has(page)) loads.set(page, new Set([...reachable(page, SRC)].map((f) => relative(SRC, f))));
      const files = loads.get(page)!;
      if (entry.anchor) {
        // The Features page draws one row for each key
        if (!files.has('components/features/FeatureRow.tsx') || !featureKeys.has(entry.anchor)) problems.push(`${anchor} is not a row of ${place.route}`);
      } else if (!source.marks.some((m) => m.pattern !== '*' && fits(m.pattern, anchor) && files.has(m.file))) problems.push(`${anchor} is not marked in anything ${place.route} loads`);
    }
    assert.deepEqual(problems, []);
  });

  it('has each setting once, at an address the page understands', () => {
    const seen = new Set<string>();
    for (const { entry, anchor, place } of entries) {
      assert.ok(!seen.has(anchor), `${anchor} is there twice`);
      seen.add(anchor);
      const url = new URL(settingHref(place, entry.query, anchor), 'https://admin.example');
      assert.equal(readFocusAnchor(url.search, url.hash), anchor);
      assert.equal(url.pathname, place.route);
    }
  });
});

describe('settings search: names in both languages', () => {
  const has = (dictionary: unknown, key: string) => typeof key.split('.').reduce<unknown>((o, part) => (o as Record<string, unknown> | undefined)?.[part], dictionary) === 'string';
  const keysOf = (text: SearchText): string[] => (typeof text === 'string' ? [text] : 'parts' in text ? text.parts.flatMap(keysOf) : 'key' in text ? [text.key, ...Object.values(text.with).flatMap(keysOf)] : []);

  it('every text exists in English and Arabic and has no gap left in a name', () => {
    const problems: string[] = [];
    for (const s of SETTINGS_CATALOG) {
      const place = sectionPlace(s);
      const names: [string, SearchText][] = [[place.anchor, place.title], [place.anchor, place.page], ...s.settings.flatMap((e): [string, SearchText][] => [[settingAnchor(s, e), e.label], ...(e.of ? ([[settingAnchor(s, e), e.of]] as [string, SearchText][]) : [])])];
      const hints: [string, SearchText][] = [...(s.help ?? []).map((h): [string, SearchText] => [place.anchor, h]), ...s.settings.flatMap((e) => (e.help ?? []).map((h): [string, SearchText] => [settingAnchor(s, e), h]))];
      for (const [id, text] of [...names, ...hints]) for (const key of keysOf(text)) {
        if (!has(en, key)) problems.push(`${id}: ${key} is not in English`);
        if (!has(ar, key)) problems.push(`${id}: ${key} is not in Arabic`);
      }
      for (const [id, text] of names) {
        const both = searchText(text);
        if (!both.en.trim() || !both.ar.trim() || /[{}]/.test(both.en + both.ar)) problems.push(`${id}: "${both.en}" / "${both.ar}"`);
        if (/فيديو/.test(both.ar)) problems.push(`${id}: «${both.ar}» should say مرئي`);
      }
    }
    assert.deepEqual(problems, []);
  });

  it('no two settings read the same: name and place together say which one it is', () => {
    const index = buildSettingsIndex(navAccessFor('super_admin'));
    for (const locale of ['en', 'ar'] as const) {
      const seen = new Map<string, string>();
      for (const section of index.sections) for (const s of section.settings) {
        const shown = [section.page[locale], section.title[locale], s.of?.[locale] ?? '', s.name[locale]].join('|');
        assert.ok(!seen.has(shown), `${s.id} and ${seen.get(shown)} both read "${shown}"`);
        seen.set(shown, s.id);
      }
    }
  });
});

describe('settings search: only what the admin may open', () => {
  it('shows a setting to exactly the admins its rule allows, and only on pages they can open', () => {
    for (const role of ROLES) {
      const access = navAccessFor(role);
      const listed = new Map(buildSettingsIndex(access).sections.flatMap((s) => s.settings.map((e) => [e.id, s.route] as const)));
      for (const { section, entry, anchor } of entries) {
        const may = entryAccess(section, entry).every((rule) => canAccessSetting({ access: rule }, access));
        assert.equal(listed.has(anchor), may, `${role}: ${anchor}`);
      }
      const closed = [...listed].filter(([, route]) => route !== '/notifications' && !mayOpen(route, access)).map(([id, route]) => `${role} finds ${id} but cannot open ${route}`);
      assert.deepEqual(closed, []);
    }
  });

  it('gives the review-only role its review settings and nothing else', () => {
    const routes = new Set(buildSettingsIndex(navAccessFor('content_reviewer')).sections.map((s) => s.route));
    assert.deepEqual([...routes].sort(), ['/moderation/review/kids/settings', '/moderation/review/settings']);
  });

  it('keeps keys, credentials and money from those who cannot change them', () => {
    const ids = (role: string) => new Set(buildSettingsIndex(navAccessFor(role)).sections.flatMap((s) => s.settings.map((e) => e.id)));
    for (const id of ['deepl-key.key', 'play-integrity-key.key', 'platform-credentials.cloudflare-media', 'thresholds.budgetUsd', 'csam-settings.webhook', 'connections.cloudflare']) {
      assert.ok(ids('super_admin').has(id), id);
      assert.ok(!ids('moderator').has(id), id);
    }
  });
});
