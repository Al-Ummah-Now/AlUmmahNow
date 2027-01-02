/**
 * Update Translations Endpoint
 * PUT /api/i18n/translations/:locale
 *
 * Admin endpoint to update translations for a locale.
 * Needs translations:manage (admins). Each changed text goes to the audit log, key by key, old and new.
 */

import { updateJson, type CasBucket } from '../../lib/r2Cas';
import { Str, Bool } from '../../lib/chanfana-params';
import { z } from 'zod';
import { AdminRoute } from '../../base/AdminRoute';
import { AppContext } from '../../base/types';
import { logger } from '../../lib/logger';
import { apiError } from '../../lib/api-error';
import { hasPermission } from '../../lib/roles';
import { auditOriginJson } from '../../lib/request-origin';
import { discardAudit, settled } from '../../lib/audit/settle';
import {
  TranslationData,
  I18nMetadata,
  AppTranslations,
  SupportedLanguage,
  AR_TRANSLATIONS,
  EN_TRANSLATIONS,
  applyTranslationOverrides,
  effectiveOverrides,
  flattenTranslations,
  nextTranslationOverrides,
  translationKindProblems,
} from '@al-ummah/shared-types';
import type { D1Database } from '../../lib/types';
import { brandCopy, brandOfEnv, type Brand } from '@al-ummah/tenancy';

const SUPPORTED_LOCALES: SupportedLanguage[] = ['en', 'ar'];

export function computeChecksum(data: string): string {
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    sum += data.charCodeAt(i);
  }
  return `${data.length}-${sum.toString(16)}`;
}

function deepMerge(target: any, source: any): any {
  const output = { ...target };
  for (const key in source) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      if (
        source[key] &&
        typeof source[key] === 'object' &&
        !Array.isArray(source[key]) &&
        target[key] &&
        typeof target[key] === 'object' &&
        !Array.isArray(target[key])
      ) {
        output[key] = deepMerge(target[key], source[key]);
      } else {
        output[key] = source[key];
      }
    }
  }
  return output;
}

/** The site's text before and after a save, by key, for the keys it changed (null: no such text). */
export interface TextChange {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

const siteDefaults = (locale: SupportedLanguage, brand: Brand) => brandCopy(locale === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS, brand, locale);

/** What a save makes of the stored file. The admin edits the text as the brand's site says it, so that is the default to compare with. */
function nextTranslations(existing: TranslationData | null, locale: SupportedLanguage, written: unknown, merge: boolean, now: string, brand: Brand): { data: TranslationData; change: TextChange } {
  const existingData = merge ? existing : null;
  const [major, minor, patch] = (existingData?.version || '1.0.0').split('.').map(Number);
  const defaults = siteDefaults(locale, brand);
  // #982: record which keys an admin set, so only those win over the
  // repo's static text; a key saved back to the repo value leaves the list.
  const previous = existingData ? effectiveOverrides(defaults, existingData) : [];
  const data: TranslationData = {
    version: `${major}.${minor}.${patch + 1}`,
    locale,
    updatedAt: now,
    translations: existingData ? deepMerge(existingData.translations, written) : (written as AppTranslations),
    overrides: nextTranslationOverrides(previous, written, defaults),
  };
  // As the site shows them, so a text nobody had changed yet has its built-in text as the old one
  const shown = (file: TranslationData | null) => flattenTranslations(file ? applyTranslationOverrides(defaults, file.translations, effectiveOverrides(defaults, file)) : defaults);
  const [old, next] = [shown(existing), shown(data)];
  const change: TextChange = { before: {}, after: {} };
  for (const key of [...new Set([...Object.keys(old), ...Object.keys(next)])].sort()) {
    if (JSON.stringify(old[key]) === JSON.stringify(next[key])) continue;
    change.before[key] = old[key] ?? null;
    change.after[key] = next[key] ?? null;
  }
  return { data, change };
}

/** The text a save is about to change, read before it is made. */
async function plannedChange(bucket: CasBucket, locale: SupportedLanguage, written: unknown, merge: boolean, now: string, brand: Brand): Promise<TextChange> {
  const stored = await bucket.get(`translations/${locale}.json`);
  return nextTranslations(stored ? (JSON.parse(await stored.text()) as TranslationData) : null, locale, written, merge, now, brand).change;
}

const isEmpty = (change: TextChange) => Object.keys(change.after).length === 0;

/**
 * A save with its audit row (`site-text:<locale>`): written before the save, and set to what the save really
 * replaced when another admin saved in between. A save that changes no text writes no row.
 */
export async function saveTranslationsAudited(db: D1Database, actorId: string, ...save: Parameters<typeof saveTranslations>): ReturnType<typeof saveTranslations> {
  const [bucket, locale, written, merge, now, brand] = save;
  const planned = await plannedChange(bucket, locale, written, merge, now, brand);
  const id = crypto.randomUUID();
  const insert = (change: TextChange) =>
    db
      .prepare('INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(id, `site-text:${locale}`, JSON.stringify(change.before), JSON.stringify(change.after), actorId, now, auditOriginJson())
      .run();
  if (!isEmpty(planned)) await insert(planned);
  const saved = await settled(db, isEmpty(planned) ? [] : id, () => saveTranslations(...save));
  if (JSON.stringify(saved.change) === JSON.stringify(planned)) return saved;
  try {
    if (isEmpty(planned)) await insert(saved.change);
    else if (isEmpty(saved.change)) await discardAudit(db, id);
    else await db.prepare('UPDATE site_settings_log SET old_value = ?, new_value = ? WHERE id = ?').bind(JSON.stringify(saved.change.before), JSON.stringify(saved.change.after), id).run();
  } catch (error) {
    // The save is made: its row (if any) shows the text as it was read just before
    logger.error('[i18n] The audit row could not be brought up to date', { locale, auditId: id, keys: Object.keys(saved.change.after), error: error instanceof Error ? error.message : String(error) });
  }
  return saved;
}

/**
 * Saves one locale's translations and its checksum in metadata.json with
 * conditional writes (SCALABILITY-AUDIT AA-5): two admins saving at once each
 * apply their change to the other's result instead of overwriting it.
 */
export async function saveTranslations(
  bucket: CasBucket,
  locale: SupportedLanguage,
  newTranslations: unknown,
  merge: boolean,
  now: string,
  brand: Brand,
): Promise<{ newVersion: string; translationJson: string; change: TextChange }> {
  let saved!: { data: TranslationData; change: TextChange };
  let translationJson = '';
  await updateJson<TranslationData>(
    bucket,
    `translations/${locale}.json`,
    (existing) => {
      saved = nextTranslations(existing, locale, newTranslations, merge, now, brand);
      translationJson = JSON.stringify(saved.data, null, 2);
      return saved.data;
    },
    { pretty: true },
  );
  const newVersion = saved.data.version;

  // Only this locale's checksum changes, on top of whatever other locales' saves wrote meanwhile.
  // The checksum is taken from the locale file as it is now (read inside the
  // retry loop), so a later save of the same locale can never be described
  // by an earlier save's checksum.
  await updateJson<I18nMetadata>(
    bucket,
    'translations/metadata.json',
    async (current) => {
      const stored = await bucket.get(`translations/${locale}.json`);
      const storedJson = stored ? await stored.text() : translationJson;
      const metadata: I18nMetadata = current ?? {
        version: '1.0.0',
        locales: SUPPORTED_LOCALES,
        defaultLocale: 'en',
        updatedAt: now,
        checksums: {},
        sections: Object.keys(saved.data.translations),
      };
      metadata.checksums = { ...metadata.checksums, [locale]: computeChecksum(storedJson) };
      metadata.updatedAt = now;
      metadata.version = newVersion;
      return metadata;
    },
    { pretty: true },
  );
  return { newVersion, translationJson, change: saved.change };
}

export class UpdateTranslationsEndpoint extends AdminRoute {
  schema = {
    tags: ['i18n'],
    summary: 'Update Translations',
    description: 'Update translations for a specific locale. Needs translations:manage (admins).',
    request: {
      params: z.object({
        locale: z.enum(['en', 'ar']).describe('Locale code (en or ar)'),
      }),
      body: {
        content: {
          'application/json': {
            schema: z.object({
              translations: z.record(z.string(), z.any()).describe('Translation key-value pairs'),
              merge: Bool({
                description: 'Whether to merge with existing translations or replace',
                default: true,
              }).optional(),
            }),
          },
        },
      },
    },
    responses: {
      '200': {
        description: 'Translations updated successfully',
        content: {
          'application/json': {
            schema: z.object({
              success: Bool({ example: true }),
              result: z.object({
                locale: Str(),
                version: Str(),
                updatedAt: Str(),
              }),
            }),
          },
        },
      },
      '400': {
        description: 'Invalid locale or request body, or a value of another kind than the built-in text (text for a list)',
        content: {
          'application/json': {
            schema: z.object({
              success: Bool({ example: false }),
              error: Str(),
            }),
          },
        },
      },
      '401': {
        description: 'Unauthorized',
        content: {
          'application/json': {
            schema: z.object({
              success: Bool({ example: false }),
              error: Str(),
            }),
          },
        },
      },
      '403': {
        description: 'Needs translations:manage',
        content: {
          'application/json': {
            schema: z.object({
              success: Bool({ example: false }),
              error: Str(),
            }),
          },
        },
      },
      '500': {
        description: 'Internal server error',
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
    const auth = c.get('auth');
    if (!hasPermission(auth?.roles, 'translations:manage')) {
      logger.warn('[i18n] Permission denied', { userId: auth?.userId, permission: 'translations:manage' });
      return apiError(c, 403, 'forbidden', { error: 'Permission translations:manage required' });
    }
    // Outside the catch-all: a bad request is chanfana's 400, not a 500
    const data = await this.getValidatedData<UpdateTranslationsEndpoint['schema']>();
    try {
      const { locale } = data.params;
      const body = data.body as { translations: Partial<AppTranslations>; merge?: boolean };
      const { translations: newTranslations, merge = true } = body;

      const userId = this.getUserId(c);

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

      // Pages read a list as a list: text saved in its place would break them
      const problems = translationKindProblems(locale === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS, newTranslations);
      if (problems.length) {
        return apiError(c, 400, 'invalid_request', { error: `${problems.slice(0, 10).join('; ')}.` });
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

      if (!c.env.REPORTS_DB) {
        logger.error('[i18n] The audit log is not configured');
        return apiError(c, 503, 'not_configured', { error: 'The audit log is not configured' });
      }

      const now = new Date().toISOString();
      const { newVersion, translationJson } = await saveTranslationsAudited(
        c.env.REPORTS_DB,
        userId,
        bucket as unknown as CasBucket,
        locale as SupportedLanguage,
        newTranslations,
        merge,
        now,
        brandOfEnv(c.env),
      );

      logger.info(`Updated ${locale} translations`, {
        userId,
        locale,
        version: newVersion,
        merge,
      });

      // Broadcast translation update via WebSocket
      try {
        const websocketUrl = c.env.WEBSOCKET_URL;
        const keyBinding = c.env.INTERNAL_API_KEY;
        const internalApiKey = typeof keyBinding === 'string' ? keyBinding : await keyBinding?.get();

        if (websocketUrl && internalApiKey) {
          const broadcastResponse = await fetch(`${websocketUrl}/broadcast`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-API-Key': internalApiKey,
            },
            body: JSON.stringify({
              channel: 'system:i18n',
              message: {
                type: 'translations:updated',
                locale,
                version: newVersion,
                updatedAt: now,
                checksum: computeChecksum(translationJson),
              },
            }),
          });

          if (broadcastResponse.ok) {
            logger.debug(`Broadcast translations update for ${locale}`);
          } else {
            logger.warn(`Failed to broadcast translations update: ${broadcastResponse.status}`);
          }
        }
      } catch (broadcastError) {
        // Don't fail the request if broadcast fails
        logger.warn('Failed to broadcast translations update:', broadcastError);
      }

      return c.json({
        success: true,
        result: {
          locale,
          version: newVersion,
          updatedAt: now,
        },
      });
    } catch (error) {
      logger.error('Error updating translations:', error);
      return c.json(
        {
          success: false,
          error: 'Failed to update translations',
        },
        500
      );
    }
  }
}
