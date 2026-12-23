/**
 * Which categories are for kids (the switch on Videos admin › Categories). Kept apart from
 * video-categories.ts so content-flags.ts can read it without loading the whole list; the loader there
 * keeps it current.
 */
import { perTenant } from './per-tenant.ts';

/** The built-in kids category: used until the list is read (video_categories, migration 0182). */
export const DEFAULT_KIDS_CATEGORIES: readonly string[] = ['islamic_kids'];

const kids = perTenant<ReadonlySet<string>>(() => new Set(DEFAULT_KIDS_CATEGORIES));

export function setKidsCategories(values: Iterable<string>): void {
  kids.value = new Set(values);
}

export const kidsCategories = (): readonly string[] => [...kids.value];

export function isKidsCategory(value: unknown): boolean {
  return typeof value === 'string' && kids.value.has(value);
}

/** The made-for-kids rules (the `ageRules` switch, api-videos lib/contentFlags.ts loadKidsRules) are on. */
const rules = perTenant(() => false);

export function setKidsRulesOn(on: boolean): void {
  rules.value = on;
}

export const kidsRulesOn = (): boolean => rules.value;

/** The list could not be read since this isolate started: the switch of any category is unknown. */
const unread = perTenant(() => false);

export function setKidsCategoriesUnread(value: boolean): void {
  unread.value = value;
}

/** For lists made from records, which do not say what was found suitable: a category that is, or may be, for kids stays empty. */
export function mayBeKidsCategory(value: unknown): boolean {
  return isKidsCategory(value) || (unread.value && typeof value === 'string' && value !== '');
}

/**
 * The condition a category's list puts on `search_videos.kids` (`column`), or null for none. While the switches are
 * unknown, what is for kids and not found suitable is left out of every category.
 */
export function kidsListedSql(category: unknown, column: string): string | null {
  if (isKidsCategory(category)) return `${column} = 2`;
  return mayBeKidsCategory(category) ? `${column} <> 1` : null;
}

/** Words that plainly mean children. Whole words only: "kidney" and "childhood" are not matches. */
const ENGLISH = new Set(['kid', 'kids', 'child', 'children', 'childrens', 'toddler', 'toddlers', 'baby', 'babies', 'preschool', 'preschooler', 'preschoolers', 'kindergarten', 'youngster', 'youngsters']);
const ARABIC = new Set(['طفل', 'اطفال', 'طفولة', 'صغار', 'رضع', 'براعم', 'اشبال']);
/** What may be written onto the front of an Arabic word: the article and one-letter particles. */
const ARABIC_PREFIXES = ['', 'ال', 'لل', 'وال', 'بال', 'ولل', 'و', 'ل', 'ب'];
/** Endings that keep the meaning: "طفلك"، "أطفالنا". */
const ARABIC_SUFFIXES = ['', 'نا', 'كم', 'ك', 'ي', 'هم'];

function arabicWord(word: string): boolean {
  for (const prefix of ARABIC_PREFIXES) {
    if (!word.startsWith(prefix)) continue;
    const rest = word.slice(prefix.length);
    for (const suffix of ARABIC_SUFFIXES) if (rest.endsWith(suffix) && ARABIC.has(rest.slice(0, rest.length - suffix.length))) return true;
  }
  return false;
}

/** The category's name is plainly about children, in English or Arabic. Only asks a person; it decides nothing. */
export function namesChildren(...labels: Array<string | null | undefined>): boolean {
  for (const label of labels) {
    if (!label) continue;
    const words = label
      .slice(0, 200)
      .toLowerCase()
      .replace(/['’]/g, '')
      .replace(/[\u064B-\u0652\u0640]/g, '')
      .replace(/[أإآ]/g, 'ا')
      .split(/[^\p{L}\p{N}]+/u);
    if (words.some((w) => ENGLISH.has(w) || arabicWord(w))) return true;
  }
  return false;
}
