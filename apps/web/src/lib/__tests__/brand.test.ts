/**
 * The page's brand (lib/brand.ts, packages/tenancy page.ts): shared copy that names the brand is filled with
 * the brand of the page, and a page of another brand shows nothing of Al Ummah Now.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { API_ERROR_CATALOGUE, HELP_AR, HELP_EN } from '@al-ummah/shared-types';
import { MADE_UP_TENANT, alUmmahNowIn, registerMadeUpTenant } from '@al-ummah/tenancy/testing';
import { getTranslations } from '@/lib/i18n';
import { apiErrorMessage, errorPageTitle, errorScreenStrings, islamicTranslations, pageCopy, publicProfileTranslations, viewerBlocksTranslations } from '@/lib/brand';

const LANGS = ['en', 'ar'] as const;
const g = globalThis as { __AUN_BRAND__?: unknown };

/** Every string in a value, functions called with sample arguments. */
function texts(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (typeof value === 'function') texts((value as (...a: unknown[]) => unknown)('x', 'y', 'z'), out);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) texts(item, out);
  return out;
}

const pageTexts = (lang: 'en' | 'ar'): string[] => [
  ...texts(getTranslations(lang)),
  ...texts(errorScreenStrings(lang)),
  errorPageTitle(lang, 'Title'),
  ...texts(islamicTranslations(lang)),
  ...texts(publicProfileTranslations(lang)),
  ...texts(viewerBlocksTranslations(lang)),
  ...texts(pageCopy(lang === 'ar' ? HELP_AR : HELP_EN, lang)),
  ...Object.keys(API_ERROR_CATALOGUE).map((code) => apiErrorMessage(code, 400, lang)),
];

describe('the page brand', () => {
  afterEach(() => {
    delete g.__AUN_BRAND__;
  });

  it.each(LANGS)('is Al Ummah Now with no brand on the page, every placeholder filled (%s)', (lang) => {
    const all = pageTexts(lang).join('\n');
    expect(all).not.toMatch(/\{(?:brand|brandNb|aBrand|ABrand|bBrand|lBrand|brandSite|brandShortSite|brandChannelSites)\}/);
    expect(getTranslations(lang).common.appName).toBe(lang === 'ar' ? 'الأمة الآن' : 'Al Ummah Now');
  });

  it.each(LANGS)('shows nothing of Al Ummah Now on a made-up brand\'s page (%s)', (lang) => {
    const remove = registerMadeUpTenant();
    try {
      g.__AUN_BRAND__ = MADE_UP_TENANT.brand;
      const all = pageTexts(lang).join('\n');
      expect(alUmmahNowIn(all)).toEqual([]);
      expect(getTranslations(lang).common.appName).toBe(MADE_UP_TENANT.brand.name[lang]);
    } finally {
      remove();
    }
  });

  it('is read through lib/brand.ts, never straight from shared-types', () => {
    const filled = /\b(?:apiErrorMessage|errorPageTitle|errorScreenStrings|islamicTranslations|publicProfileTranslations|viewerBlocksTranslations)\b/;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        // gone.ts runs after the page, outside its context: it fills them with the env's brand itself
        else if (/\.tsx?$/.test(name) && !/lib\/(?:brand|seo\/gone)\.ts$/.test(path)) {
          const imports = readFileSync(path, 'utf8').match(/import\s*\{[^}]*\}\s*from\s*['"]@al-ummah\/shared-types['"]/g) ?? [];
          if (imports.some((line) => filled.test(line))) offenders.push(path);
        }
      }
    };
    walk(join(__dirname, '..', '..'));
    expect(offenders).toEqual([]);
  });
});
