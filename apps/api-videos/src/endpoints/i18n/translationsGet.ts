/**
 * Get Translations Endpoint
 * GET /api/i18n/translations/:locale
 *
 * Fetches full translations for a locale from R2 storage.
 * Supports ETag caching for efficient updates.
 *
 * The answer is the repo's static translations with the keys an admin edited
 * (the stored file's `overrides`) taken from the store, so a string changed in
 * the repo is served as soon as this worker deploys (#982). A file without
 * `overrides` (written before #982) is served as stored. Either way a stored
 * value of another kind than the built-in one (text for a list) is not served.
 */

import { Str, Bool } from '../../lib/chanfana-params';
import { z } from 'zod';
import { PublicRoute, AppContext } from '../../base';
import { logger } from '../../lib/logger';
import {
  TranslationData,
  SupportedLanguage,
  AR_TRANSLATIONS,
  EN_TRANSLATIONS,
  applyTranslationOverrides,
  storedOverrides,
  withBuiltInKinds,
} from '@al-ummah/shared-types';
import { brandCopy, brandOfEnv, type Brand } from '@al-ummah/tenancy';

const SUPPORTED_LOCALES: SupportedLanguage[] = ['en', 'ar'];

const TRANSLATIONS_CACHE_CONTROL = 'public, max-age=0, must-revalidate';

const STATIC_TRANSLATIONS = { en: EN_TRANSLATIONS, ar: AR_TRANSLATIONS } as const;

/** The repo's text as this brand's site says it. */
const staticTranslations = (locale: SupportedLanguage, brand: Brand) => brandCopy(STATIC_TRANSLATIONS[locale], brand, locale);

// tenant-safe: keyed by each brand's own copy of the built-in texts
const staticFingerprints = new WeakMap<object, string>();

function normalizeEtag(tag: string): string {
  const trimmed = tag.trim().replace(/^W\//, '');
  return trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2
    ? trimmed.slice(1, -1)
    : trimmed;
}

const BARE_ETAG_RE = /^[A-Za-z0-9._-]+$/;
// RFC 9110 §8.8.3: etagc = %x21 / %x23-7E / obs-text (%x80-FF)
const isEtagChar = (code: number) => code === 0x21 || (code >= 0x23 && code <= 0x7e) || (code >= 0x80 && code <= 0xff);

function parseIfNoneMatchTags(header: string): string[] | null {
  const tags: string[] = [];
  let i = 0;
  const n = header.length;
  while (i < n) {
    while (i < n && (header[i] === ' ' || header[i] === '\t' || header[i] === ',')) i++;
    if (i >= n) break;
    const start = i;
    if (header.startsWith('W/"', i)) i += 2;
    if (header[i] === '"') {
      i++;
      while (i < n && header[i] !== '"') {
        if (!isEtagChar(header.charCodeAt(i))) return null;
        i++;
      }
      if (i >= n) return null; // unclosed quote
      i++;
      tags.push(header.slice(start, i));
      while (i < n && (header[i] === ' ' || header[i] === '\t')) i++;
      if (i < n && header[i] !== ',') return null; // trailing junk after quoted tag
    } else {
      // Legacy bare-tag compatibility for clients holding pre-quoted ETags.
      while (i < n && header[i] !== ',') i++;
      const token = header.slice(start, i).trim();
      if (!BARE_ETAG_RE.test(token)) return null; // rejects `*` in list or malformed tokens
      tags.push(token);
    }
  }
  return tags.length > 0 ? tags : null;
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  const tags = parseIfNoneMatchTags(trimmed);
  if (!tags) return false;
  const target = normalizeEtag(etag);
  return tags.some((tag) => normalizeEtag(tag) === target);
}

/** A short hash of this build's static translations in the brand's words, so the ETag changes when a deploy or the brand changes them. */
export function staticFingerprint(locale: SupportedLanguage, brand: Brand): string {
  const translations = staticTranslations(locale, brand);
  let fingerprint = staticFingerprints.get(translations);
  if (!fingerprint) {
    const json = JSON.stringify(translations);
    let hash = 0;
    for (let i = 0; i < json.length; i++) hash = (Math.imul(hash, 31) + json.charCodeAt(i)) | 0;
    fingerprint = `${json.length.toString(36)}${(hash >>> 0).toString(36)}`;
    staticFingerprints.set(translations, fingerprint);
  }
  return fingerprint;
}

export class GetTranslationsEndpoint extends PublicRoute {
  schema = {
    tags: ['i18n'],
    summary: 'Get Translations',
    description: 'Fetch full translations for a specific locale. Supports ETag caching.',
    request: {
      params: z.object({
        locale: z.enum(['en', 'ar']).describe('Locale code (en or ar)'),
      }),
      headers: z.object({
        'if-none-match': Str({ description: 'ETag for cache validation' }).optional().nullable(),
      }),
    },
    responses: {
      '200': {
        description: 'Translations for the requested locale',
        content: {
          'application/json': {
            schema: z.object({
              success: Bool({ example: true }),
              result: z.object({
                locale: Str(),
                version: Str(),
                updatedAt: Str(),
                translations: z.any(),
                overrides: z
                  .array(Str())
                  .optional()
                  .describe('Keys an admin edited (dotted paths); only these differ from the repo text'),
              }),
            }),
          },
        },
      },
      '304': {
        description: 'Not Modified - client cache is valid',
      },
      '400': {
        description: 'Invalid locale',
        content: {
          'application/json': {
            schema: z.object({
              success: Bool({ example: false }),
              error: Str(),
            }),
          },
        },
      },
      '404': {
        description: 'Translations not found',
        content: {
          'application/json': {
            schema: z.object({
              success: Bool({ example: false }),
              error: Str(),
            }),
          },
        },
      },
    },
  };

  async handle(c: AppContext) {
    try {
      const data = await this.getValidatedData<typeof this.schema>();
      const { locale } = data.params;
      const ifNoneMatch = c.req.header('if-none-match');

      // Validate locale
      if (!SUPPORTED_LOCALES.includes(locale as SupportedLanguage)) {
        return c.json(
          {
            success: false,
            error: `Invalid locale: ${locale}. Supported: ${SUPPORTED_LOCALES.join(', ')}`,
          },
          400
        );
      }

      // Get the global_settings bucket
      const bucket = c.env.global_settings;
      if (!bucket) {
        logger.error('global_settings bucket not configured');
        return c.json(
          {
            success: false,
            error: 'i18n storage not configured',
          },
          500
        );
      }

      // Fetch translations from R2
      const key = `translations/${locale}.json`;
      const object = await bucket.get(key);

      if (!object) {
        logger.debug(`Translations not found for locale: ${locale}`);
        return c.json(
          {
            success: false,
            error: `Translations not found for locale: ${locale}`,
          },
          404
        );
      }

      // Check ETag for cache validation: the stored file and this build's static text
      const etag = `"${normalizeEtag(object.etag)}-${staticFingerprint(locale as SupportedLanguage, brandOfEnv(c.env))}"`;
      if (matchesIfNoneMatch(ifNoneMatch, etag)) {
        return new Response(null, {
          status: 304,
          headers: {
            'ETag': etag,
            'Cache-Control': TRANSLATIONS_CACHE_CONTROL,
          },
        });
      }

      // Parse and return translations
      const translationData: TranslationData = await object.json();
      const overrides = storedOverrides(translationData);
      const builtIn = staticTranslations(locale as SupportedLanguage, brandOfEnv(c.env));
      const translations = overrides
        ? applyTranslationOverrides(builtIn, translationData.translations, overrides)
        : withBuiltInKinds(builtIn, translationData.translations);

      logger.debug(`Fetched translations for locale: ${locale}, version: ${translationData.version}`);

      return c.json(
        {
          success: true,
          result: {
            locale: translationData.locale,
            version: translationData.version,
            updatedAt: translationData.updatedAt,
            translations,
            ...(overrides ? { overrides } : {}),
          },
        },
        200,
        {
          'ETag': etag,
          'Cache-Control': TRANSLATIONS_CACHE_CONTROL,
        }
      );
    } catch (error) {
      logger.error('Error fetching translations:', error);
      return c.json(
        {
          success: false,
          error: 'Failed to fetch translations',
        },
        500
      );
    }
  }
}
