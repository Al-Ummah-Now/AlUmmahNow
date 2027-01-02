/**
 * Every detail in the audit log has a name in English and Arabic, checked against the code that writes
 * the log (support/audit-detail-names.ts): a detail or a settings field added there fails here until it
 * has a text in `auditLog.detailKeys` (or `platformSettings.rateLimitNames`) of both languages.
 */
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TENANT_SETTING_PATHS } from '@al-ummah/tenancy';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { createTranslator } from '../src/i18n/translate';
import { detailKeyLabel } from '../src/components/audit/audit-model';
import { auditDetailNames, type AuditDetailNames, type Shape } from './support/audit-detail-names';

const SHARED = 'packages/shared-types/src';
const API_ROUTES = 'apps/api-videos/src/routers';

/**
 * What a file passes on whole, and the types that say which fields it can have. A value that is not
 * here fails the test: add the type it has, so its fields are checked too.
 */
const PASSED_ON: Readonly<Record<string, { values: readonly string[]; shapes: readonly Shape[] }>> = {
  'lib/workflows/tier-actions.ts': { values: ['Object.fromEntries(Object.keys(op.input).map((k) => [k, current[k] ?? null]))'], shapes: [`${API_ROUTES}/admin.router.ts#TierBody`] },
  'routers/content.router.ts': {
    values: ['edit', 'previousOf(current as never, edit)', 'Object.fromEntries(item.changes.map((ch) => [ch.field, ch.from ?? null]))', 'input', 'current.settings'],
    shapes: [
      ...['ChannelEdit', 'VideoEdit', 'UserEdit', 'PrayerSettingsBody', 'PrayerPurgeBody'].map((s) => `${API_ROUTES}/admin.router.ts#${s}`),
      `${SHARED}/caption-settings.ts#CaptionSettings`,
      `${SHARED}/live-providers.ts#LiveRoutingSettings`,
    ],
  },
  // The fields of an ad that changed (NAMED_THERE)
  'routers/ads.router.ts': { values: ['only(is)', 'only(was)'], shapes: [] },
  'routers/sites.router.ts': { values: ['changed', 'previous'], shapes: [[`${SHARED}/site.ts#SiteSettings`, ['status', 'tier', 'slug', 'limits']]] },
  'routers/media.router.ts': { values: ['current', 'parsed.value', 'current.settings'], shapes: [`${SHARED}/media-delivery.ts#DeliverySettings`, `${SHARED}/media-providers.ts#MediaSettings`] },
  'routers/platformLimits.router.ts': { values: ['effectiveRates(before)', 'effectiveRates(limits)'], shapes: [`${SHARED}/platform-limits.ts#EDGE_RATE_LIMIT_CEILINGS`] },
  'routers/social.router.ts': { values: ['body'], shapes: [`${SHARED}/social.ts#SocialPlatformSettings`] },
  'routers/billing.router.ts': { values: ['input'], shapes: [`${SHARED}/billing.ts#BillingTaxSettings`, `${SHARED}/billing.ts#TierPrice`] },
  'routers/support.router.ts': {
    values: ['input'],
    shapes: [[`${API_ROUTES}/support.router.ts#CountryBody`, ['supporters', 'creators', 'reason']], `${SHARED}/support.ts#SupportPolicy`, `${SHARED}/support.ts#CollectorFeeSchedule`, `${SHARED}/support-apps.ts#AppSupportSettings`],
  },
  // An import source's changed fields and the test library purge's tuning are picked by name there (NAMED_THERE)
  'routers/adminImport.router.ts': { values: ['details'], shapes: [] },
  'routers/staleUploads.router.ts': { values: ['tuning'], shapes: [] },
  'routers/videoCategories.router.ts': { values: ['changed', 'Object.fromEntries(Object.keys(changed).map((k) => [k, previous[k as keyof typeof previous]]))'], shapes: [] },
  'routers/brandSettings.router.ts': { values: ['Object.fromEntries(changes.map((ch) => [ch.path, ch.from]))'], shapes: [] },
  // The history of the Discovery page, read back from the log
  'routers/discovery.router.ts': { values: ['change.details ?? null'], shapes: [] },
  // The apps' documents: their fields are app names, flags and versions an admin made up, shown as written
  'routers/appConfig.router.ts': { values: ['current', 'normalized', 'body.value'], shapes: [] },
};
/** Settings written as text the checker does not look into. */
const AS_TEXT: readonly Shape[] = [
  [`${SHARED}/retention.ts#RetentionSettings`, ['softDeleteDays', 'errorDays']],
  [`${SHARED}/download-rate-limit.ts#DownloadRateLimitSettings`, ['perDay', 'burstPerMinute']],
  'apps/admin-api/src/routers/release-notes.router.ts#editorial',
  `${SHARED}/mobile-apps.ts#MobileAppsSettings`,
  `${SHARED}/review-alerts.ts#ReviewAlertSettings`,
];
/** Names the code picks out of a list or a request, one by one. */
const NAMED_THERE = [
  // An import source's changes
  'label', 'schedule', 'importMode', 'enabled',
  // The fields of an ad (admin-api lib/ads/store.ts auditFields)
  'link', 'media', 'surfaces', 'firstDay', 'lastDay', 'priority',
  // The test library purge's tuning
  'minAgeMinutes', 'concurrency', 'pageSize', 'statuses',
  // A category's changes; a settings change that may not have been saved; a removed fixed cost
  'retired', 'failed', 'removed',
  // The fields an old profile fills in the new one (shared-types legacy-profiles.ts)
  ...['firstName', 'lastName', 'displayName', 'bio'].flatMap((f) => [f, `${f}Localized.en`, `${f}Localized.ar`]), 'avatarUrl', 'coverUrl',
  // The brand's settings
  ...TENANT_SETTING_PATHS,
];

const words = (messages: typeof en, key: string): string | undefined => {
  const texts = messages as unknown as { auditLog: { detailKeys: Record<string, string> }; platformSettings: { rateLimitNames: Record<string, string> } };
  return Object.hasOwn(texts.platformSettings.rateLimitNames, key) ? texts.platformSettings.rateLimitNames[key] : texts.auditLog.detailKeys[key.replaceAll('.', '_')];
};

describe('the names of the audit log\u2019s details', () => {
  let found: AuditDetailNames;
  before(() => {
    found = auditDetailNames([...Object.values(PASSED_ON).flatMap((p) => p.shapes), ...AS_TEXT]);
    for (const name of NAMED_THERE) if (!found.names.has(name)) found.names.set(name, ['NAMED_THERE']);
  });

  it('are all found in the code that writes the log', () => {
    // One of each way a detail is written; without them the check below would pass on an empty list
    for (const name of ['source', 'reportIds', 'tokenId', 'installId', 'softDeleteDays', 'liveMaxStreamMinutes', 'COMMENT_LIMITER']) assert.ok(found.names.has(name), `${name} was not found`);
    const unknown = Object.fromEntries([...found.passedOn].map(([file, values]) => [file, values.filter((v) => !PASSED_ON[file]?.values.includes(v))]).filter(([, values]) => values!.length));
    assert.deepEqual(unknown, {}, 'These are written to the audit log but their fields are not known: add their types to PASSED_ON');
  });

  it('have a text in English and in Arabic', () => {
    const missing = [...found.names].filter(([name]) => !words(en, name) || !words(ar as typeof en, name)).map(([name, where]) => `${name} (${where[0]})`);
    assert.deepEqual(missing, [], 'Add these names to auditLog.detailKeys in messages/en.ts and messages/ar.ts');
    const notArabic = [...found.names.keys()].filter((name) => !/[\u0600-\u06FF]/.test(words(ar as typeof en, name)!));
    assert.deepEqual(notArabic, []);
  });

  it('are what the log shows', () => {
    const t = createTranslator('en');
    const tAr = createTranslator('ar');
    for (const name of found.names.keys()) {
      for (const [tr, messages, digit] of [[t, en, '4'], [tAr, ar as typeof en, '٤']] as const) assert.equal(detailKeyLabel(name, tr), words(messages, name)!.replace('{#4}', digit));
    }
    assert.deepEqual([detailKeyLabel('source', t), detailKeyLabel('source', tAr)], ['Source', 'المصدر']);
    assert.deepEqual([detailKeyLabel('identity.name.en', t), detailKeyLabel('COMMENT_LIMITER', tAr)], ['Name (English)', 'التعليقات']);
    // A name nobody has written yet still shows
    assert.equal(detailKeyLabel('constructor', tAr), 'constructor');
  });
});
