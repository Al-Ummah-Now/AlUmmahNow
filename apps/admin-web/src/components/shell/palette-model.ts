/**
 * The command palette (⌘K / Ctrl+K): pages from the nav, every setting (lib/settings-search), and people, channels,
 * videos and more from the admin suggest endpoints, in one list. Pure, so matching and keyboard movement are tested
 * without a browser (test/shell.test.ts, test/settings-search.test.ts).
 */
import type { AdminSuggestion, AdminSuggestKind } from '@al-ummah/shared-types';
import { MIN_QUERY } from '@/components/search/autocomplete-model';
import { fold } from '@/lib/help/search';
import { matchSettings, type SearchableSetting } from '@/lib/settings-search/match';
import type { NavAccess, NavItem } from './nav-model';
import type { MessageKey } from '@/i18n/translate';

/** Suggestions asked for per kind: enough to recognise the item, few enough to scan. */
export const PER_KIND = 4;
/** Pages shown when nothing is typed. */
export const START_PAGES = 6;
/** Settings shown before "Show all", so people and videos stay in reach under a word many settings share */
export const SETTINGS_SHOWN = 8;

/** A sidebar page, or a tab of a split area with its area's label (nav-model pageEntries) */
export type PageEntry = NavItem & { parent?: MessageKey };

export type PaletteOption =
  | { type: 'page'; id: string; item: PageEntry; label: string }
  | { type: 'setting'; id: string; setting: SearchableSetting }
  /** Shows the settings left out, `count` in all */
  | { type: 'all-settings'; id: string; count: number }
  | { type: 'entity'; id: string; suggestion: AdminSuggestion };

/** Kinds this admin may search, in the order they are shown. */
export function paletteKinds(access: NavAccess): AdminSuggestKind[] {
  // The review-only shell (VR7) searches pages only: users, channels and the rest are admin pages
  if (access.reviewOnly) return [];
  const kinds: AdminSuggestKind[] = ['user', 'channel', 'video', 'playlist', 'report'];
  if (access.contact) kinds.push('contact');
  if (access.errors) kinds.push('error');
  return kinds;
}

/**
 * Pages whose label (in the admin's language, or in English) contains every typed word.
 * Nothing typed: the first pages, so the palette is useful as soon as it opens.
 */
export function matchPages(query: string, items: PageEntry[], label: (item: PageEntry) => string, englishLabel: (item: PageEntry) => string): PaletteOption[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const pages = items
    .filter((item) => {
      if (!words.length) return true;
      const haystack = `${fold(label(item))} ${fold(englishLabel(item))}`;
      return words.every((w) => haystack.includes(w));
    })
    .map((item): PaletteOption => ({ type: 'page', id: `page-${item.href}`, item, label: label(item) }));
  return words.length ? pages : pages.slice(0, START_PAGES);
}

export const asksForEntities = (query: string): boolean => query.trim().length >= MIN_QUERY;

/** The settings that match, best first; only the first ones until the admin asks for all of them. */
export function settingOptions(query: string, settings: readonly SearchableSetting[], all: boolean): { options: PaletteOption[]; total: number } {
  if (!asksForEntities(query)) return { options: [], total: 0 };
  const found = matchSettings(query, settings);
  // One more than fits is shown rather than hidden behind a button
  const shown = all || found.length <= SETTINGS_SHOWN + 1 ? found : found.slice(0, SETTINGS_SHOWN);
  const options = shown.map(({ setting }): PaletteOption => ({ type: 'setting', id: `setting-${setting.id}`, setting }));
  if (shown.length < found.length) options.push({ type: 'all-settings', id: 'all-settings', count: found.length });
  return { options, total: found.length };
}

/** A page is what was typed ("Costs"), not only a place that mentions it: its own name starts with the text */
export function namesAPage(query: string, pages: readonly PaletteOption[], names: (item: PageEntry) => readonly string[]): boolean {
  const typed = fold(query.trim());
  return typed !== '' && pages.some((p) => p.type === 'page' && names(p.item).some((name) => fold(name).startsWith(typed)));
}

/**
 * Pages and settings first (they are instant), then each kind's suggestions in kind order. Settings come before the
 * pages unless a page's own name is what was typed, so a setting is never under a list of pages or people.
 */
export function paletteOptions(
  pages: PaletteOption[],
  results: Partial<Record<AdminSuggestKind, AdminSuggestion[]>>,
  kinds: AdminSuggestKind[],
  settings: PaletteOption[] = [],
  pagesFirst = true,
): PaletteOption[] {
  const entities = kinds.flatMap((kind) =>
    (results[kind] ?? []).slice(0, PER_KIND).map((suggestion): PaletteOption => ({ type: 'entity', id: `${kind}-${suggestion.id}`, suggestion })),
  );
  return [...(pagesFirst ? [...pages, ...settings] : [...settings, ...pages]), ...entities];
}

/** Arrow keys wrap around; an empty list has no active option. */
export function move(active: number, count: number, step: 1 | -1): number {
  if (count === 0) return -1;
  if (active < 0) return step === 1 ? 0 : count - 1;
  return (active + step + count) % count;
}
