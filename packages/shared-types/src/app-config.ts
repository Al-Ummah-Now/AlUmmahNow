/**
 * Remote config & feature flags for the native apps (Epic 9.3/9.5): the platforms, apps and
 * formats the APP_CONFIG documents use. api-videos validates and evaluates the documents
 * (lib/app-config.ts, lib/feature-flags.ts); the videos admin edits them (issue #413) and checks
 * a draft with the same rules before sending it.
 */

export const APP_CONFIG_PLATFORMS = ['ios', 'ipados', 'tvos', 'macos', 'android', 'androidtv', 'firetv', 'windows', 'linux', 'tizen', 'webos', 'web'] as const;
export const APP_CONFIG_APPS = ['viewer', 'studio', 'tools', 'admin'] as const;
export type AppConfigPlatform = (typeof APP_CONFIG_PLATFORMS)[number];
export type AppConfigApp = (typeof APP_CONFIG_APPS)[number];
/** Whether a stored document's app name is one we still have (an app can be removed after it was written). */
export const isAppConfigApp = (app: unknown): app is AppConfigApp => (APP_CONFIG_APPS as readonly unknown[]).includes(app);

/** The documents in the APP_CONFIG namespace. */
export const APP_CONFIG_DOCUMENT_KEYS = ['flags', 'config', 'versions'] as const;
export type AppConfigDocumentKey = (typeof APP_CONFIG_DOCUMENT_KEYS)[number];

/**
 * An app build's version: 3 or 4 numeric parts (1.4.2, 2026.11.22.2; a missing 4th part is 0), an optional
 * semver pre-release (`-preview.3`) and optional build metadata (`+abc`, ignored). Wiki AUN-APP-UPDATES §2.1.
 */
export const APP_CONFIG_SEMVER = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:\.(\d{1,6}))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;
/** A flag or config key: lower case, starting with a letter. */
export const APP_CONFIG_RULE_KEY = /^[a-z][a-z0-9_.-]{0,63}$/;
/** A `versions` entry: `<app>/<platform>` or `<app>/*` (every platform of the app), optionally for one channel (`#beta`). */
export const APP_CONFIG_VERSIONS_KEY = /^[a-z]+\/([a-z]+|\*)(#(stable|beta))?$/;
/** Rules per document. */
export const APP_CONFIG_MAX_RULES = 500;

/**
 * Operational values the native apps read from the `config` document (#1434). Each is a number
 * with a range: a save outside it is refused, and the API clamps what it serves (so the ceiling
 * holds even for a document written before the range existed). No rule: the app's built-in default.
 * Only super admins change these keys; admins keep editing the rest of the document.
 *
 * - `telemetry.sample_rate`: share of sessions that send playback-quality telemetry, 0 to 1
 *   (1 = all). Crash reports are never sampled out. Core aun-telemetry `sample_rate`.
 * - `sync.position_push_seconds`: how often a playing app pushes the watch position, 10 to 300 s.
 *   Core aun-sync `position_push_interval_ms` (the local save every 5 s stays on the device).
 */
export const APP_CONFIG_TYPED_KEYS = {
  'telemetry.sample_rate': { min: 0, max: 1, default: 1, integer: false },
  'sync.position_push_seconds': { min: 10, max: 300, default: 30, integer: true },
} as const;
export type AppConfigTypedKey = keyof typeof APP_CONFIG_TYPED_KEYS;

export const isAppConfigTypedKey = (key: unknown): key is AppConfigTypedKey =>
  typeof key === 'string' && Object.prototype.hasOwnProperty.call(APP_CONFIG_TYPED_KEYS, key);

/** Why a typed key's value can't be saved, or null. */
export function appConfigTypedValueProblem(key: AppConfigTypedKey, value: unknown): 'not_a_number' | 'not_whole' | 'out_of_range' | null {
  const spec = APP_CONFIG_TYPED_KEYS[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'not_a_number';
  if (spec.integer && !Number.isInteger(value)) return 'not_whole';
  return value < spec.min || value > spec.max ? 'out_of_range' : null;
}

/** What the API serves for a typed key: the value held to its range, or undefined (not a number: the app's default). */
export function clampAppConfigTypedValue(key: AppConfigTypedKey, value: unknown): number | undefined {
  const spec = APP_CONFIG_TYPED_KEYS[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const held = Math.min(spec.max, Math.max(spec.min, value));
  return spec.integer ? Math.round(held) : held;
}

/** One rule of the `flags` or `config` document; the first matching rule of a key decides it. */
export interface AppConfigRule {
  key: string;
  enabled?: boolean;
  platforms?: AppConfigPlatform[];
  apps?: AppConfigApp[];
  minVersion?: string;
  maxVersion?: string;
  /** Language prefixes: `ar` matches `ar`, `ar-EG`, ... */
  locales?: string[];
  /** Percent of installs (0..100), stable per install id and key */
  rollout?: number;
  value?: unknown;
  note?: string;
}

export interface AppConfigVersionPolicy {
  minimumVersion: string;
  latestVersion?: string;
  storeUrl?: string;
  /** Release notes for one version only, in English and Arabic (wiki AUN-APP-UPDATES §3.4) */
  notesOverrides?: Record<string, { en: string; ar: string }>;
  /** Shown on the forced-update screen, in English and Arabic */
  message?: { en: string; ar: string };
}

export type AppConfigVersionsDocument = Record<string, AppConfigVersionPolicy>;

/** What an app build is, for a dry run. */
export interface AppConfigContext {
  platform: AppConfigPlatform;
  app: AppConfigApp;
  version: string;
  locale?: string;
  installId?: string;
}

/** What GET /api/v1/app-config answers that build (the dry run's result). */
export interface AppConfigResult {
  api: { current: string; supported: string[] };
  update: { status: 'ok' | 'recommended' | 'required'; minimumVersion: string; latestVersion: string | null; storeUrl: string | null };
  flags: Record<string, unknown>;
  config: Record<string, unknown>;
}

/**
 * -1 / 0 / 1 by semver precedence over 4 numeric parts: `2026.11.22` = `2026.11.22.0` < `2026.11.22.2`;
 * a pre-release is below its release (`1.5.0-preview.2` < `1.5.0-preview.10` < `1.5.0`); build metadata
 * (`+…`) is ignored. Throws on a malformed version.
 */
export function compareAppVersions(a: string, b: string): number {
  const pa = APP_CONFIG_SEMVER.exec(a);
  const pb = APP_CONFIG_SEMVER.exec(b);
  if (!pa || !pb) throw new Error(`invalid version: ${!pa ? a : b}`);
  for (let i = 1; i <= 4; i++) {
    const d = Number(pa[i] ?? 0) - Number(pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return comparePreRelease(pa[5], pb[5]);
}

/**
 * -1 / 0 / 1 over the numeric parts only: `1.4.0-beta.1` counts as `1.4.0`. Feature-flag and config
 * rules (`minVersion` / `maxVersion`) use this, so a beta of 1.4.0 already gets 1.4.0's flags.
 */
export function compareAppVersionCores(a: string, b: string): number {
  const pa = APP_CONFIG_SEMVER.exec(a);
  const pb = APP_CONFIG_SEMVER.exec(b);
  if (!pa || !pb) throw new Error(`invalid version: ${!pa ? a : b}`);
  for (let i = 1; i <= 4; i++) {
    const d = Number(pa[i] ?? 0) - Number(pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Semver §11: no pre-release > any pre-release; identifiers compared left to right, numbers below words. */
function comparePreRelease(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  const xa = a.split('.');
  const xb = b.split('.');
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    const ia = xa[i];
    const ib = xb[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) {
      const d = Number(ia) - Number(ib);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
  }
  return 0;
}

/** Two documents are the same with key order ignored (a document read back from KV equals the one an editor started from). */
export function sameAppConfigDocument(a: unknown, b: unknown): boolean {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));
}
