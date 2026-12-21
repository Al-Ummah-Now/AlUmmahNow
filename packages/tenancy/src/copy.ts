/**
 * Brand names in text (wiki AUN-TENANTS, rule 6). Copy says `{brand}` and is filled with the tenant's brand
 * when it is read, never in the build:
 *
 * | Placeholder | Al Ummah Now |
 * |---|---|
 * | `{brand}` | Al Ummah Now / الأمة الآن |
 * | `{brandNb}` | the same, held on one line (no-break spaces) |
 * | `{aBrand}`, `{ABrand}` | an / An Al Ummah Now (English) |
 * | `{bBrand}`, `{lBrand}` | بالأمة الآن / للأمة الآن (Arabic: the prefix joins the name) |
 * | `{brandSite}` | alummahnow.net |
 * | `{brandShortSite}` | alummahnow.link |
 * | `{brandChannelSites}` | alummahnow.org |
 *
 * Other placeholders (`{count}`, ICU plurals) are left for the code that fills them.
 */
import { brandName, brandOf } from './brand.ts';
import type { Brand, TenantApp } from './types.ts';

const ARABIC = /^[\u0600-\u06ff]/;

/** «بـ» and «لـ» joined to a name: «للأمة» loses the alif, and a name in Latin letters takes a tatweel («بـVideoHat»). */
export function arabicPrefixed(prefix: 'ب' | 'ل', name: string): string {
  if (!ARABIC.test(name)) return `${prefix}ـ${name}`;
  return prefix === 'ل' && name.startsWith('ال') ? `ل${name.slice(1)}` : `${prefix}${name}`;
}

const withArticle = (name: string): string => `${/^[aeiou]/i.test(name) ? 'an' : 'a'} ${name}`;
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

const PLACEHOLDERS: Record<string, (brand: Brand, name: string) => string> = {
  brand: (_, name) => name,
  brandNb: (_, name) => name.replace(/ /g, '\u00a0'),
  aBrand: (_, name) => withArticle(name),
  ABrand: (_, name) => capital(withArticle(name)),
  bBrand: (_, name) => arabicPrefixed('ب', name),
  lBrand: (_, name) => arabicPrefixed('ل', name),
  brandSite: (brand) => brand.site,
  brandShortSite: (brand) => brand.domains.production.shortLinks ?? brand.site,
  brandChannelSites: (brand) => brand.channelSites?.production ?? brand.site,
};

/** One text with its brand placeholders filled. */
export function brandText(text: string, brand: Brand, locale: string): string {
  if (!text.includes('{')) return text;
  return text.replace(/\{([a-zA-Z]+)\}/g, (whole, key: string) => (Object.hasOwn(PLACEHOLDERS, key) ? PLACEHOLDERS[key]!(brand, brandName(brand, locale)) : whole));
}

// Tenant-safe: the inner key is the brand itself, so two brands never share an entry
const filled = new WeakMap<object, WeakMap<Brand, Map<string, unknown>>>();

function fill(value: unknown, brand: Brand, locale: string): unknown {
  if (typeof value === 'string') return brandText(value, brand, locale);
  if (typeof value === 'function') return (...args: unknown[]) => fill((value as (...a: unknown[]) => unknown)(...args), brand, locale);
  if (Array.isArray(value)) return value.map((item) => fill(item, brand, locale));
  const proto = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (proto !== Object.prototype && proto !== null) return value;
  return Object.fromEntries(Object.entries(value as object).map(([key, item]) => [key, fill(item, brand, locale)]));
}

/** A whole table of copy in one language, filled. The same table and brand give the same object back. */
export function brandCopy<T extends object>(copy: T, brand: Brand, locale: string): T {
  let byBrand = filled.get(copy);
  if (!byBrand) filled.set(copy, (byBrand = new WeakMap()));
  let byLocale = byBrand.get(brand);
  if (!byLocale) byBrand.set(brand, (byLocale = new Map()));
  let out = byLocale.get(locale);
  if (!out) byLocale.set(locale, (out = fill(copy, brand, locale)));
  return out as T;
}

/**
 * Text a shared migration wrote into every tenant's database in Al Ummah Now's words, with this brand's name
 * in place of it. Al Ummah Now's own text comes back unchanged.
 */
export function rebrandSeedText(text: string, brand: Brand, locale: string): string {
  const ours = brandOf();
  if (brand === ours) return text;
  const forms = ['{ABrand}', '{aBrand}', '{bBrand}', '{lBrand}', '{brand}'].filter((form) => (locale === 'ar' ? !/^\{a/i.test(form) : !/^\{[bl]B/.test(form)));
  return forms.reduce((out, form) => out.replaceAll(brandText(form, ours, locale), brandText(form, brand, locale)), rebrandDomains(text, ours, brand));
}

/** Each host and domain of one brand named as the other's; one the other has no host for becomes its site. */
function rebrandDomains(text: string, from: Brand, to: Brand): string {
  const pairs = (['production', 'stage', 'qa'] as const).flatMap((env) =>
    (Object.keys(from.domains[env]) as TenantApp[]).map((app): [string | undefined, string] => [from.domains[env][app], to.domains[env][app] ?? to.site]),
  );
  pairs.push([from.channelSites?.production, to.channelSites?.production ?? to.site], [from.site, to.site]);
  return pairs
    .filter((pair): pair is [string, string] => !!pair[0])
    .sort((a, b) => b[0].length - a[0].length)
    .reduce((out, [ours, theirs]) => out.replaceAll(ours, theirs), text);
}

/** A JSON document written once in Al Ummah Now's words (an API's own docs), said as this brand. */
export function rebrandDocument<T>(doc: T, brand: Brand): T {
  if (brand === brandOf()) return doc;
  return JSON.parse(rebrandSeedText(JSON.stringify(doc).replaceAll('Al-Ummah Now', 'Al Ummah Now'), brand, 'en')) as T;
}
