/**
 * Brand settings: what an admin may change about a brand (wiki AUN-TENANTS §4, §5). One row per setting
 * in the tenant's own database, SEARCH_DB `tenant_settings` (api-videos search migration 0178), with who
 * set it and when. No row: the default, which is the brand's own registry entry and never another
 * brand's. Domains are the registry's. Feature switches keep their own table (`feature_switches`), and
 * alert and contact inboxes theirs (`site_settings`), both in the tenant's databases too.
 */
import { brandLinks, brandOrigin } from './brand.ts';
import { getTenant } from './registry.ts';
import type { Brand, Tenant, TenantEnvironment, TenantId } from './types.ts';

export const TENANT_SETTING_PATHS = [
  'identity.name.en',
  'identity.name.ar',
  'identity.logo',
  'identity.icon',
  'emails.senderName',
  'emails.senderAddress',
  'emails.replyTo',
  'legal.terms',
  'legal.privacy',
  'legal.guidelines',
] as const;
export type TenantSettingPath = (typeof TENANT_SETTING_PATHS)[number];

export const isTenantSettingPath = (v: unknown): v is TenantSettingPath => typeof v === 'string' && (TENANT_SETTING_PATHS as readonly string[]).includes(v);

/** Every value is text. Null: the brand has none (no reply-to address, or no such page). */
export type TenantSettingValues = Record<TenantSettingPath, string | null>;

/** Why a value is refused; the page shows it next to the field. */
export type TenantSettingProblem =
  | 'not_text'
  | 'empty'
  | 'too_long'
  | 'bad_characters'
  | 'not_arabic'
  | 'not_an_email'
  | 'not_a_url'
  | 'not_on_brand_domain';

export const TENANT_NAME_MAX = 60;
export const TENANT_URL_MAX = 500;
const EMAIL_MAX = 254;

/** Control, direction and unseen characters, and markup. */
// eslint-disable-next-line no-control-regex
const UNSAFE_NAME = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff<>"\\]/;
/** A mail header's display name would need quoting for these. */
const UNSAFE_SENDER = /[,;:@()[\]]/;
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+)$/;

type Checked = { ok: true; value: string } | { ok: false; problem: TenantSettingProblem };
const bad = (problem: TenantSettingProblem): Checked => ({ ok: false, problem });

const onBrandDomain = (tenant: Tenant, host: string): boolean => tenant.zones.some((zone) => host === zone || host.endsWith(`.${zone}`));

/** An https address. `{lang}` in the path stands for the page's language (`en`, `ar`), as in the registry's links. */
function checkUrl(value: string, allow: (url: URL) => boolean): Checked {
  if (value.length > TENANT_URL_MAX) return bad('too_long');
  let url: URL;
  try {
    url = new URL(value.replaceAll('{lang}', 'en'));
  } catch {
    return bad('not_a_url');
  }
  if (!/^https:\/\//i.test(value) || url.protocol !== 'https:' || url.username || url.password || /[\s<>"'\\]/.test(value) || /^https:\/\/[^/]*\{/i.test(value)) return bad('not_a_url');
  return allow(url) ? { ok: true, value } : bad('not_on_brand_domain');
}

function checkEmail(value: string, allow: (domain: string) => boolean): Checked {
  if (value.length > EMAIL_MAX) return bad('too_long');
  const address = value.toLowerCase();
  const domain = EMAIL.exec(address)?.[1];
  if (!domain || address.startsWith('.') || address.includes('..') || address.includes('.@')) return bad('not_an_email');
  return allow(domain) ? { ok: true, value: address } : bad('not_on_brand_domain');
}

/** Checks one submitted value and returns it as it is stored, or the reason it is refused. */
export function checkTenantSetting(tenant: Tenant, path: TenantSettingPath, raw: unknown): Checked {
  if (typeof raw !== 'string') return bad('not_text');
  const value = raw.trim();
  if (!value) return bad('empty');
  switch (path) {
    case 'identity.name.en':
    case 'identity.name.ar':
    case 'emails.senderName':
      if (value.length > TENANT_NAME_MAX) return bad('too_long');
      if (UNSAFE_NAME.test(value)) return bad('bad_characters');
      if (path === 'emails.senderName' && UNSAFE_SENDER.test(value)) return bad('bad_characters');
      if (path === 'identity.name.ar' && !/\p{Script=Arabic}/u.test(value)) return bad('not_arabic');
      return { ok: true, value };
    // Pictures come from the brand's own hosts: another host could change or drop them, and would see every visitor
    case 'identity.logo':
    case 'identity.icon':
      return value.includes('{') ? bad('not_a_url') : checkUrl(value, (url) => onBrandDomain(tenant, url.hostname));
    // Mail may only leave from the brand's own domain
    case 'emails.senderAddress':
      return checkEmail(value, (domain) => onBrandDomain(tenant, domain));
    case 'emails.replyTo':
      return checkEmail(value, () => true);
    case 'legal.terms':
    case 'legal.privacy':
    case 'legal.guidelines':
      return checkUrl(value, () => true);
  }
}

/** `Al Ummah Now <support@alummahnow.net>` → its two parts. */
function splitSender(from: string): { name: string; address: string } {
  // Plain string search, not a regex: the text comes from settings and may be long
  const text = from.trim();
  const open = text.lastIndexOf('<');
  const address = open >= 0 && text.endsWith('>') ? text.slice(open + 1, -1) : '';
  return address && !address.includes('>')
    ? { name: text.slice(0, open).trim(), address }
    : { name: '', address: text };
}

/** The defaults: this tenant's own registry entry. A brand without a page or a picture has null, never Al Ummah Now's. */
export function defaultTenantSettings(tenantId: TenantId, env: TenantEnvironment): TenantSettingValues {
  const { brand } = getTenant(tenantId);
  const web = brandOrigin(brand, 'web', env);
  const links = brandLinks(brand, env);
  const sender = splitSender(brand.email.from);
  const picture = (path: string) => (path.startsWith('/') ? (web ? `${web}${path}` : null) : path);
  return {
    'identity.name.en': brand.name.en,
    'identity.name.ar': brand.name.ar,
    'identity.logo': picture(brand.logo.large),
    'identity.icon': picture(brand.icons.icon512),
    'emails.senderName': sender.name || brand.name.en,
    'emails.senderAddress': sender.address,
    'emails.replyTo': null,
    'legal.terms': links.terms ?? null,
    'legal.privacy': links.privacy ?? null,
    'legal.guidelines': links.guidelines ?? null,
  };
}

/** A saved value, with who saved it and when. */
export interface SavedTenantSetting {
  value: string;
  by: string | null;
  at: string;
}
export type SavedTenantSettings = Partial<Record<TenantSettingPath, SavedTenantSetting>>;

/** Where a value comes from: "Platform default", or "Set by … on …". */
export type TenantSettingSource = { kind: 'default' } | { kind: 'admin'; by: string | null; at: string };

/** The D1 calls used here (a Worker's D1Database, or the tests' SQLite). */
export interface TenantSettingsDb {
  prepare(sql: string): {
    bind(...values: unknown[]): unknown;
    all<T>(): Promise<{ results?: T[] }>;
  };
  batch(statements: never[]): Promise<unknown>;
}

/**
 * The saved settings in this tenant's database. A value that no longer passes the checks (a domain the
 * brand gave up, a hand edit) is left out, so the default applies. Throws when the database can't be read.
 */
export async function readSavedTenantSettings(db: TenantSettingsDb, tenantId: TenantId): Promise<SavedTenantSettings> {
  const tenant = getTenant(tenantId);
  const { results } = await db.prepare('SELECT path, value, updated_by, updated_at FROM tenant_settings').all<{ path: string; value: string; updated_by: string | null; updated_at: string }>();
  const out: SavedTenantSettings = {};
  for (const row of results ?? []) {
    if (!isTenantSettingPath(row.path)) continue;
    const checked = checkTenantSetting(tenant, row.path, row.value);
    if (checked.ok) out[row.path] = { value: checked.value, by: row.updated_by, at: row.updated_at };
  }
  return out;
}

export interface TenantSettingsChange {
  set: Partial<Record<TenantSettingPath, string>>;
  reset: TenantSettingPath[];
}

/** Saves and resets in one batch, so a page's Save lands whole or not at all. Values must have passed checkTenantSetting. */
export async function writeTenantSettings(db: TenantSettingsDb, change: TenantSettingsChange, actorId: string, now = new Date()): Promise<void> {
  const at = now.toISOString();
  const statements = [
    ...Object.entries(change.set).map(([path, value]) =>
      db
        .prepare(
          `INSERT INTO tenant_settings (path, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (path) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        )
        .bind(path, value, actorId, at),
    ),
    ...change.reset.map((path) => db.prepare('DELETE FROM tenant_settings WHERE path = ?').bind(path)),
  ];
  if (statements.length) await db.batch(statements as never[]);
}

/** The values in force: the saved ones over the brand's defaults. */
export function effectiveTenantSettings(tenantId: TenantId, env: TenantEnvironment, saved: SavedTenantSettings): TenantSettingValues {
  const out = defaultTenantSettings(tenantId, env);
  for (const path of TENANT_SETTING_PATHS) if (saved[path]) out[path] = saved[path].value;
  return out;
}

/** The registry's brand with the saved name, pictures, sender, reply-to and legal pages. With nothing saved it is the registry's own object. */
export function brandWithSettings(brand: Brand, saved: SavedTenantSettings): Brand {
  const value = (path: TenantSettingPath) => saved[path]?.value;
  if (!TENANT_SETTING_PATHS.some((path) => saved[path])) return brand;
  const logo = value('identity.logo');
  const icon = value('identity.icon');
  const sender = splitSender(brand.email.from);
  const senderName = value('emails.senderName') ?? sender.name;
  const senderAddress = value('emails.senderAddress') ?? sender.address;
  const legal = (['terms', 'privacy', 'guidelines'] as const).flatMap((page) => {
    const link = value(`legal.${page}`);
    return link ? [[page, link] as const] : [];
  });
  return {
    ...brand,
    name: { en: value('identity.name.en') ?? brand.name.en, ar: value('identity.name.ar') ?? brand.name.ar },
    logo: logo ? { ...brand.logo, mark: logo, markSrcSet: `${logo} 1x`, large: logo, full: logo, email: logo } : brand.logo,
    icons: icon ? { favicon: icon, appleTouch: icon, icon192: icon, icon512: icon } : brand.icons,
    email: { ...brand.email, from: senderName ? `${senderName} <${senderAddress}>` : senderAddress, ...(value('emails.replyTo') ? { replyTo: value('emails.replyTo') } : {}) },
    ...(legal.length ? { legal: Object.fromEntries(legal) } : {}),
  };
}
