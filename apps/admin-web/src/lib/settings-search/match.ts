/**
 * The settings search in the browser: the index (GET /api/settings-search) prepared once, then matched on every key
 * press. Pure, so what is found and in which order is tested without a browser (test/settings-search.test.ts).
 */
import { settingHref } from '@/components/settings/anchor';
import type { Locale } from '@/i18n/config';
import type { Localized, SettingsIndex } from './index-types';
import { normalize, queryWords, stem, wordsOf } from './text';

export interface SearchableSetting {
  id: string;
  href: string;
  name: Localized;
  place: Localized;
  /** Folded names, each language, with and without what they are for */
  names: string[];
  /** The same names with each word cut to its stem; worked out once, not on every key press */
  stemmed: string[];
  /** The folded names as the result shows them */
  shown: string[];
  nameWords: string[];
  placeWords: string[];
  more: string[];
}

const unique = (words: string[]) => [...new Set(words)];
const stems = (texts: readonly string[]) => unique(texts.flatMap(wordsOf).map(stem));

export function prepareSettings(index: SettingsIndex): SearchableSetting[] {
  return index.sections.flatMap((section) =>
    section.settings.map((s): SearchableSetting => {
      const isSection = s.id === section.anchor;
      const both = (l: Locale) => (s.of ? `${s.of[l]}: ${s.name[l]}` : s.name[l]);
      // The section says where a setting is, unless that repeats the page's name or the result's own
      const at = (l: Locale) => (isSection || section.title[l] === section.page[l] ? section.page[l] : `${section.page[l]} › ${section.title[l]}`);
      const names = unique([s.name.en, s.name.ar, both('en'), both('ar')].map(normalize));
      return {
        id: s.id,
        href: settingHref({ route: section.route, anchor: section.anchor, query: section.query }, s.query, s.id),
        name: { en: both('en'), ar: both('ar') },
        place: { en: at('en'), ar: at('ar') },
        names,
        stemmed: names.map((n) => n.split(' ').map(stem).join(' ')),
        shown: [both('en'), both('ar')].map(normalize),
        nameWords: stems([both('en'), both('ar')]),
        placeWords: stems([section.page.en, section.page.ar, section.title.en, section.title.ar]),
        more: s.x ? s.x.split(' ') : [],
      };
    }),
  );
}

/** How well a setting matches; lower is better: the name starts with it, the name has it, its place, its description */
export const RANK = { starts: 0, phrase: 1, name: 2, place: 3, related: 4 } as const;

const startsAny = (words: readonly string[], w: string) => words.some((x) => x.startsWith(w));

function rankOf(s: SearchableSetting, phrase: string, words: readonly string[]): number | null {
  const typed = words.join(' ');
  if (s.names.some((n) => n.startsWith(phrase)) || s.stemmed.some((n) => n.startsWith(typed))) return RANK.starts;
  if (s.names.some((n) => ` ${n}`.includes(` ${phrase}`))) return RANK.phrase;
  // Inside a word only from three letters: "ai" is not in "Paid"
  const inName = (w: string) => startsAny(s.nameWords, w) || (w.length > 2 && s.nameWords.some((x) => x.includes(w)));
  if (words.every(inName)) return RANK.name;
  const inPlace = (w: string) => inName(w) || startsAny(s.placeWords, w);
  if (words.every(inPlace)) return RANK.place;
  return words.every((w) => inPlace(w) || startsAny(s.more, w)) ? RANK.related : null;
}

export interface SettingMatch {
  setting: SearchableSetting;
  rank: number;
}

/** The settings that match every typed word, best first; the exact name first; equally good ones keep the catalogue's order. */
export function matchSettings(query: string, settings: readonly SearchableSetting[]): SettingMatch[] {
  const phrase = normalize(query);
  const words = queryWords(query);
  if (!phrase || !words.length) return [];
  const found: (SettingMatch & { exact: number; whole: number; inName: number })[] = [];
  for (const setting of settings) {
    const rank = rankOf(setting, phrase, words);
    if (rank !== null) found.push({ setting, rank, exact: Number(setting.shown.includes(phrase)) + Number(setting.names.includes(phrase)), whole: words.filter((w) => setting.nameWords.includes(w)).length, inName: words.filter((w) => startsAny(setting.nameWords, w)).length });
  }
  return found.sort((a, b) => a.rank - b.rank || b.exact - a.exact || b.whole - a.whole || b.inName - a.inName).map(({ setting, rank }) => ({ setting, rank }));
}
