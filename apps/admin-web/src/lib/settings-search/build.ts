/**
 * Builds the settings index from the catalogue (catalog.ts) for one admin: only the settings they may open, by the
 * rule their pages use (canAccessSetting), in both languages. Names, places and related words only: a setting's value
 * is never read here.
 */
import { createTranslator, type Translator } from '@/i18n/translate';
import type { NavAccess } from '@/components/shell/nav-model';
import { SETTINGS_REGISTRY, canAccessSetting, type SettingAccessRule } from '@/lib/settings-relations';
import { SETTINGS_CATALOG, type SearchText, type SettingEntry, type SettingSection } from './catalog';
import type { IndexedSection, IndexedSetting, Localized, SettingsIndex } from './index-types';
import { stem, wordsOf } from './text';

/** A creator tier as a result: the Tiers page shows one card for each */
export interface IndexedTier {
  id: string;
  name: string;
  nameAr: string | null;
}

export const sectionPlace = (s: SettingSection) => {
  const def = s.place ?? SETTINGS_REGISTRY[s.section!];
  return { route: def.route, anchor: def.anchor, query: def.query, page: 'page' in def ? def.page : def.pageLabelKey, access: def.access, title: s.title ?? ('labelKey' in def ? def.labelKey : def.page) };
};

/** Every setting's anchor: its mark on the page */
export const settingAnchor = (s: SettingSection, e: SettingEntry): string => e.anchor ?? `${sectionPlace(s).anchor}.${e.name}`;

/** Both a section and one of its settings must be open to the admin */
export const entryAccess = (s: SettingSection, e?: SettingEntry): SettingAccessRule[] => [sectionPlace(s).access, ...(e?.access ? [e.access] : [])];

type Speakers = Record<'en' | 'ar', Translator>;

/** Made for each index: the texts carry the name of the brand that asks */
const speakers = (): Speakers => ({ en: createTranslator('en'), ar: createTranslator('ar') });

export function searchText(text: SearchText, say: Speakers = speakers()): Localized {
  const one = (locale: 'en' | 'ar'): string => {
    if (typeof text === 'string') return say[locale](text);
    if ('parts' in text) return text.parts.map((part) => searchText(part, say)[locale]).join(locale === 'ar' ? '، ' : ', ');
    if (!('key' in text)) return text[locale];
    return say[locale](text.key, Object.fromEntries(Object.entries(text.with).map(([name, value]) => [name, searchText(value, say)[locale]])));
  };
  return { en: one('en'), ar: one('ar') };
}

/** A hint's numbers are filled in on its page; here only its words count */
const withoutGaps = (text: string): string => {
  let out = text;
  for (let before = ''; before !== out; ) {
    before = out;
    out = out.replace(/\{[^{}]*\}/g, ' ');
  }
  return out;
};

/** The words of the descriptions and the related words that the name and the place do not already have */
function related(help: readonly SearchText[] | undefined, words: string | undefined, have: readonly Localized[], say: Speakers): string | undefined {
  const known = new Set(have.flatMap((t) => [...wordsOf(t.en), ...wordsOf(t.ar)]).map(stem));
  const out = new Set<string>();
  const texts = [words ?? '', ...(help ?? []).map((text) => searchText(text, say)).flatMap((t) => [withoutGaps(t.en), withoutGaps(t.ar)])];
  for (const word of texts.flatMap(wordsOf).map(stem)) if (word.length > 1 && !known.has(word)) out.add(word);
  return out.size ? [...out].join(' ') : undefined;
}

export function buildSettingsIndex(access: NavAccess, tiers: readonly IndexedTier[] = []): SettingsIndex {
  const open = (rules: SettingAccessRule[]) => rules.every((rule) => canAccessSetting({ access: rule }, access));
  const say = speakers();
  const sections: IndexedSection[] = [];
  for (const s of SETTINGS_CATALOG) {
    const place = sectionPlace(s);
    if (!open(entryAccess(s))) continue;
    const page = searchText(place.page, say);
    const title = searchText(place.title, say);
    const settings: IndexedSetting[] = [];
    const add = (id: string, name: Localized, of: Localized | undefined, x: string | undefined, query?: Readonly<Record<string, string>>) =>
      settings.push({ id, name, ...(of ? { of } : {}), ...(x ? { x } : {}), ...(query ? { query } : {}) });
    if (s.listed !== false) add(place.anchor, title, undefined, related(s.help, s.words, [title, page], say));
    for (const e of s.settings) {
      if (!open(entryAccess(s, e))) continue;
      const name = searchText(e.label, say);
      const of = e.of ? searchText(e.of, say) : undefined;
      add(settingAnchor(s, e), name, of, related(e.help, e.words, [name, title, page, ...(of ? [of] : [])], say), e.query);
    }
    if (s.section === 'tiers-limits') {
      for (const tier of tiers) add(`tier-${tier.id}`, { en: tier.name, ar: tier.nameAr ?? tier.name }, searchText('creators.colTier', say), undefined);
    }
    if (settings.length) sections.push({ route: place.route, anchor: place.anchor, ...(place.query ? { query: place.query } : {}), page, title, settings });
  }
  return { sections };
}
