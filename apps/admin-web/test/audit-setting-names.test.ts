/**
 * Every setting in the audit log has a name in English and Arabic, checked against the keys admin-api
 * writes (support/audit-setting-keys.ts): a new one fails here until `auditLog.settings` has its text in
 * both languages. A text whose setting is not written (yet) is fine.
 */
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { createTranslator } from '../src/i18n/translate';
import { settingLabel } from '../src/components/audit/audit-model';
import { auditSettingKeys, type AuditSettingKeys } from './support/audit-setting-keys';

/** Rows about an item (a video, a channel…) show the item, not a setting: describeKey in admin-api's lib/audit/feed.ts. */
const ABOUT_AN_ITEM = ['content:', 'trash:', 'processing:video:', 'media:video:', 'uploads:stale:'];
const MIGRATIONS = join(__dirname, '../../cost-monitor/migrations');

/** The alert thresholds are rows the migrations add; an admin changes them by id. */
const thresholds = () =>
  readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith('.sql'))
    .flatMap((f) => [...readFileSync(join(MIGRATIONS, f), 'utf8').matchAll(/INTO ops_thresholds\b[^;]*?VALUES([^;]*);/g)])
    .flatMap((m) => [...m[1]!.matchAll(/\(\s*'([^']+)'/g)])
    .map((m) => `ops:threshold:${m[1]}`);

const texts = (messages: unknown) => (messages as { auditLog: { settings: Record<string, string> } }).auditLog.settings;
const keyOf = (setting: string) => setting.replace(/[^A-Za-z0-9]+/g, '_').toLowerCase();

/** Settings kept per item: the rest of the key is an id, so the name before it is enough. */
const PER_ITEM = ['costs:credential', 'costs:fixed', 'costs:job', 'costs:subscription', 'feature', 'media:backfill', 'media:bunny-retire', 'ops:threshold', 'platform-credential', 'release-notes', 'social:credentials'];
function isPerItem(setting: string, key: string): boolean {
  return PER_ITEM.some((p) => keyOf(p) === key && setting.startsWith(`${p}:`));
}

describe('the names of the audit log’s settings', () => {
  let found: AuditSettingKeys;
  let settings: string[];
  before(() => {
    found = auditSettingKeys();
    settings = [...found.keys.keys(), ...thresholds()].filter((k) => !ABOUT_AN_ITEM.some((p) => k.startsWith(p)));
  });

  it('are all found in the code that writes the log', () => {
    assert.deepEqual(found.unknown, [], 'These settings keys could not be read from the code: teach support/audit-setting-keys.ts how they are written');
    // One of each way a key is written; without them the checks below would pass on an empty list
    for (const key of ['platform:rate-limits', 'costs:plans', 'media:long-videos', 'uploads:reaper:mode', 'app-config:flags', 'social:credentials:*', 'qaf:sources', 'release-notes:AlUmmahNow:*:*', 'ops:threshold:dlq-backlog']) {
      assert.ok(settings.includes(key), `${key} was not found`);
    }
  });

  it('have a text in English and in Arabic', () => {
    const named = (messages: unknown, setting: string) => {
      // A threshold needs its own text; one kept per item needs the text of what comes before the id
      const exact = setting.startsWith('ops:threshold:') && !setting.endsWith('*');
      return Object.entries(texts(messages)).some(([key, text]) => text && (keyOf(setting) === key || (!exact && keyOf(setting).startsWith(`${key}_`) && isPerItem(setting, key))));
    };
    const missing = settings.filter((s) => !named(en, s) || !named(ar, s)).map((s) => `${s} (${found.keys.get(s) ?? 'cost-monitor/migrations'})`);
    assert.deepEqual(missing, [], 'Add these settings to auditLog.settings in messages/en.ts and messages/ar.ts');
    assert.deepEqual(Object.keys(texts(ar)).filter((k) => !/[\u0600-\u06FF]/.test(texts(ar)[k]!)), []);
  });

  it('are what the log shows', () => {
    const t = createTranslator('en');
    const tAr = createTranslator('ar');
    for (const s of settings) for (const tr of [t, tAr]) assert.notEqual(settingLabel(s, tr), s);
    assert.deepEqual([settingLabel('platform:rate-limits', t), settingLabel('platform:rate-limits', tAr)], ['Rate limits', 'حدود المعدّل']);
    // The longest name that fits, then what the row is about
    assert.equal(settingLabel('release-notes:AlUmmahNow:v1.2:web', t), 'Release notes (AlUmmahNow v1.2 web)');
    assert.equal(settingLabel('ops:threshold:new-rule', t), 'Alert threshold (new-rule)');
    assert.equal(settingLabel('ops:threshold:dlq-backlog', t), 'Alert threshold: messages that failed every retry');
    // Never a user's id or a row's
    assert.equal(settingLabel('costs:subscription:usr_1', t), 'Costs: own alert emails');
    assert.equal(settingLabel('costs:fixed:0b1c', tAr), 'التكاليف: تكلفة ثابتة');
    // A setting nobody has named yet still shows
    assert.equal(settingLabel('constructor', t), 'constructor');
  });
});
