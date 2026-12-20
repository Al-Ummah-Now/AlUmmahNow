/**
 * The tabs of Captions & translation (owner 2026-12-20: "why is this page not split into tabs?"). Pure: no React or
 * DOM, so the layout, the tab pages, the old-link redirects and the tests (test/caption-settings-tabs.test.ts) read
 * the same rules.
 *
 * Each tab is its own route under /captions-settings (nav-model SUB_PAGES, like every split area). The settings form
 * is one draft kept in the area's layout, so moving between tabs keeps every edit; a tab with unsaved edits or a value
 * to fix carries a mark. The page was one long scroll until 2026-12-20: its section links (`?focus=<anchor>`,
 * `#<anchor>`: Related settings, the feature registry, Errors page items) open the tab that now holds that section.
 */
import type { CaptionSettingPath, CaptionSettings } from '@al-ummah/shared-types';

export const CAPTIONS_AREA = '/captions-settings';

export const CAPTION_TABS = ['budget', 'transcription', 'translation', 'deepl-key', 'titles', 'quran', 'history'] as const;
export type CaptionTab = (typeof CAPTION_TABS)[number];

/** The tabs with fields of the settings form (one Save saves the whole draft) */
export const CAPTION_FORM_TABS: readonly CaptionTab[] = ['budget', 'transcription', 'translation', 'titles'];

export function captionTabHref(tab: CaptionTab): string {
  return tab === 'budget' ? CAPTIONS_AREA : `${CAPTIONS_AREA}/${tab}`;
}

/**
 * The tab that holds each section anchor. Besides the settings registry's anchors: the DeepL key panel (`deepl-key`,
 * in Errors page items the processor raises; its own tab since the owner's 2026-12-20 rule that a page ends at its
 * Save, because the key card has its own Save key, Test key and Remove), `inline` (the feature registry's older name for the titles section) and
 * the cards that had no anchor before the split.
 */
export const CAPTION_ANCHOR_TABS: Readonly<Record<string, CaptionTab>> = {
  'caption-budget': 'budget',
  'caption-usage': 'budget',
  'caption-transcription': 'transcription',
  'caption-translation': 'translation',
  'caption-deepl': 'translation',
  'deepl-key': 'deepl-key',
  'caption-inline': 'titles',
  inline: 'titles',
  quran: 'quran',
  'caption-history': 'history',
};

/** The tab that holds a section anchor, or null for one that is not on this page. Own keys only (`#constructor`) */
export function tabForAnchor(anchor: string | null | undefined): CaptionTab | null {
  if (!anchor || !Object.hasOwn(CAPTION_ANCHOR_TABS, anchor)) return null;
  return CAPTION_ANCHOR_TABS[anchor]!;
}

/**
 * Where an old link to the one-page address goes: the tab that holds its section, with the other query parameters
 * kept and the section in both `?focus=` and `#` (SettingAnchorFocus scrolls to it and focuses it). Null when it
 * stays on the first tab (Budget & usage) or names no section of this page.
 */
export function anchorRedirect(anchor: string | null, search = ''): string | null {
  const tab = tabForAnchor(anchor);
  if (!tab || tab === 'budget') return null;
  const params = new URLSearchParams(search);
  params.set('focus', anchor!);
  return `${captionTabHref(tab)}?${params.toString()}#${encodeURIComponent(anchor!)}`;
}

/** The tab whose field a settings path (a save's field error) belongs to */
export function tabOfPath(path: CaptionSettingPath | string): CaptionTab {
  if (path === 'model' || path.startsWith('transcription.')) return 'transcription';
  if (path.startsWith('translation.')) return 'translation';
  if (path.startsWith('inline.') || path.startsWith('viewerTitles.') || path.startsWith('viewerDownload.')) return 'titles';
  return 'budget';
}

/** The tabs with a field error, in tab order */
export function tabsWithProblems(paths: Iterable<string>): CaptionTab[] {
  const found = new Set<CaptionTab>();
  for (const path of paths) found.add(tabOfPath(path));
  return CAPTION_TABS.filter((tab) => found.has(tab));
}

/** Where a save with field errors takes the admin: the current tab when it has one, else the first tab with one */
export function errorTabToShow(current: CaptionTab, paths: Iterable<string>): CaptionTab | null {
  const tabs = tabsWithProblems(paths);
  if (tabs.length === 0) return null;
  return tabs.includes(current) ? current : tabs[0]!;
}

/** The DeepL languages field as the admin typed it, read as the list a save sends */
export function parseDeeplLanguages(text: string): string[] {
  return text.split(/[\s,]+/).map((l) => l.trim().toLowerCase()).filter(Boolean);
}

/**
 * The form tabs whose fields differ from the saved settings. `deeplLanguages` is the field's text (compared as the
 * list it saves as, so "en, fr" and "en,fr" are the same).
 */
export function changedTabs(saved: CaptionSettings, draft: CaptionSettings, deeplLanguages: string): CaptionTab[] {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const out: CaptionTab[] = [];
  if (!same([saved.monthlyBudgetUsd, saved.budgetDailyShare], [draft.monthlyBudgetUsd, draft.budgetDailyShare])) out.push('budget');
  if (!same([saved.model, saved.transcription], [draft.model, draft.transcription])) out.push('transcription');
  if (!same(saved.translation, { ...draft.translation, deeplLanguages: parseDeeplLanguages(deeplLanguages) })) out.push('translation');
  if (!same([saved.inline, saved.viewerTitles, saved.viewerDownload], [draft.inline, draft.viewerTitles, draft.viewerDownload])) out.push('titles');
  return out;
}
