/**
 * The admin guide's synced copy (wiki AUN-ADMIN-HELP "The full admin guide"; owner decisions AH-D3 to
 * AH-D8, 2026-12-09). The help text lives only in AlUmmahNowWiki `help/<app>/{en,ar}/`; the wiki builds
 * help-dist (scripts/help/build.mjs there) and publishes it to its public `help-dist` branch. Each
 * environment's Help sync job (api-videos lib/admin/help-sync.ts, the `help.sync` admin job) copies it
 * into that environment's global_settings bucket; admin-api serves it to admin-web.
 *
 * Shared here: the help-dist shapes, the R2 keys, the sync steps and the check a copy must pass before an
 * admin switches to it.
 */
import { ADMIN_HELP_USED_IDS } from './admin-help-ids.ts';

export { ADMIN_HELP_USED_IDS };

/** The admins whose help is synced from the wiki. The Auth and CMS admins read the same wiki later. */
export const ADMIN_HELP_APPS = ['videos-admin'] as const;
export type AdminHelpApp = (typeof ADMIN_HELP_APPS)[number];
export const ADMIN_HELP_LOCALES = ['en', 'ar'] as const;
export type AdminHelpLocale = (typeof ADMIN_HELP_LOCALES)[number];
/** The help-dist format version this code reads (scripts/help/lib.mjs SCHEMA in the wiki). */
export const ADMIN_HELP_SCHEMA = 1;

/** The public wiki repository and its help-dist branch, read without a token. */
export const ADMIN_HELP_REPO = 'Al-Ummah-Now/AlUmmahNowWiki';
export const ADMIN_HELP_DIST_URL = `https://raw.githubusercontent.com/${ADMIN_HELP_REPO}/help-dist`;
export const adminHelpDistUrl = (app: AdminHelpApp, file: string, base = ADMIN_HELP_DIST_URL) => `${base.replace(/\/$/, '')}/${app}/${file}`;
/** "Edit on GitHub" for a page: its file on the wiki's main branch. */
export const adminHelpEditUrl = (path: string) => `https://github.com/${ADMIN_HELP_REPO}/edit/main/${path}`;
export const adminHelpPrUrl = (pr: number) => `https://github.com/${ADMIN_HELP_REPO}/pull/${pr}`;
export const adminHelpCommitUrl = (sha: string) => `https://github.com/${ADMIN_HELP_REPO}/commit/${sha}`;

/**
 * The sync checks the wiki every 5 minutes. raw.githubusercontent.com caches a branch file for up to 5
 * minutes, and the wiki's build takes a minute or two, so a merged change shows within 15 minutes (AH-D4).
 */
export const ADMIN_HELP_SYNC_EVERY_MINUTES = 5;
/** The links check (Help status, reference links) runs once a day at this UTC time. */
export const ADMIN_HELP_LINKS_AT_UTC = '06:17';

// ── R2 keys (global_settings) ────────────────────────────────────────────────────────────────────

export const adminHelpKeys = (app: AdminHelpApp) => ({
  /** The copy the admin shows: switched in one write when a sync passes its checks */
  current: `help/${app}/current.json`,
  /** The last check of the wiki (time, ETag, result), written by every scheduled check */
  status: `help/${app}/status.json`,
  /** A copy's bundles, one folder per wiki commit; the current and the previous copy are kept */
  copyPrefix: `help/${app}/copies/`,
  bundle: (commit: string, locale: AdminHelpLocale) => `help/${app}/copies/${commit}/bundle.${locale}.json`,
  /** Pictures by content hash, shared by every copy that has them */
  picturePrefix: `help/${app}/pictures/`,
  picture: (hash: string) => `help/${app}/pictures/${hash}.webp`,
});

// ── help-dist shapes ─────────────────────────────────────────────────────────────────────────────

export const ADMIN_HELP_KINDS = ['page', 'task', 'runbook', 'glossary', 'guide', 'whats-new'] as const;
export type AdminHelpKind = (typeof ADMIN_HELP_KINDS)[number];
export const ADMIN_HELP_TIP_KINDS = ['card', 'setting', 'badge', 'chart', 'progress', 'field'] as const;
export type AdminHelpTipKind = (typeof ADMIN_HELP_TIP_KINDS)[number];
export const ADMIN_HELP_BADGE_TONES = ['neutral', 'info', 'success', 'warning', 'danger'] as const;
export type AdminHelpBadgeTone = (typeof ADMIN_HELP_BADGE_TONES)[number];
export const ADMIN_HELP_CALLOUTS = ['note', 'tip', 'important', 'warning', 'caution'] as const;
/** Picture versions: `<device>.<scheme>` within a language. */
export const ADMIN_HELP_PICTURE_VARIANTS = ['desktop.dark', 'desktop.light', 'phone.dark', 'phone.light'] as const;
export type AdminHelpPictureVariant = (typeof ADMIN_HELP_PICTURE_VARIANTS)[number];

/** Inline text: a plain string, or a node. Links are resolved by the wiki's build. */
export type AdminHelpInline =
  | string
  | { t: 'b' | 'i'; c: AdminHelpInline[] }
  | { t: 'code'; v: string }
  | { t: 'ref'; id: string; n: number | null }
  | { t: 'badge'; tone: AdminHelpBadgeTone; c: AdminHelpInline[] }
  | { t: 'link'; to: 'page' | 'term'; id: string; anchor: string | null; c: AdminHelpInline[] }
  | { t: 'link'; to: 'admin'; path: string; c: AdminHelpInline[] }
  | { t: 'link'; to: 'external'; url: string; c: AdminHelpInline[] };

export interface AdminHelpListItem {
  c: AdminHelpInline[];
  sub?: AdminHelpBlock;
}

export type AdminHelpBlock =
  | { t: 'h'; level: 2 | 3; id: string; c: AdminHelpInline[] }
  | { t: 'p'; c: AdminHelpInline[] }
  | { t: 'ul'; items: AdminHelpListItem[] }
  | { t: 'ol'; start: number | null; items: AdminHelpListItem[] }
  | { t: 'quote'; c: AdminHelpBlock[] }
  | { t: 'callout'; kind: (typeof ADMIN_HELP_CALLOUTS)[number]; c: AdminHelpBlock[] }
  | { t: 'table'; align: ('center' | 'end' | null)[]; head: AdminHelpInline[][]; rows: AdminHelpInline[][][] }
  | { t: 'codeblock'; lang: string | null; v: string };

export interface AdminHelpTip {
  anchor: string;
  kind: AdminHelpTipKind;
  text: string;
  caution: string | null;
}

export interface AdminHelpReference {
  id: string;
  n: number;
  provider: string;
  url: string;
  title: string;
  why: string | null;
}

export interface AdminHelpPicture {
  id: string;
  route: string;
  anchor: string | null;
  focus: string | null;
  caption: string | null;
  files: Partial<Record<AdminHelpPictureVariant, { file: string; hash: string }>>;
}

export interface AdminHelpPage {
  id: string;
  kind: AdminHelpKind;
  area: string;
  title: string;
  short: string | null;
  summary: string;
  route: string | null;
  roles: string[];
  feature: string | null;
  job: string | null;
  parent: string | null;
  order: number | null;
  aliases: string[];
  badges: string[];
  see_also: string[];
  backlinks: string[];
  /** The wiki file, e.g. help/videos-admin/en/costs/overview.md */
  path: string;
  updated: { sha: string | null; date: string | null; pr: number | null };
  headings: { id: string; level: number; text: string }[];
  tips: Record<string, AdminHelpTip>;
  references: AdminHelpReference[];
  screenshots: AdminHelpPicture[];
  body: AdminHelpBlock[];
}

export interface AdminHelpArea {
  id: string;
  order: number;
  icon: string;
  title: string;
  summary: string;
  routes: string[];
}

export interface AdminHelpBundle {
  schema: number;
  app: string;
  locale: AdminHelpLocale;
  commit: string;
  areas: AdminHelpArea[];
  providers: Record<string, { name: string; badge: string; tone: string }>;
  roles: Record<string, string>;
  pages: AdminHelpPage[];
}

export interface AdminHelpManifest {
  schema: number;
  app: string;
  commit: string;
  commitDate: string;
  builtAt: string;
  repo: string;
  pages: number;
  bundles: Record<AdminHelpLocale, { file: string; sha256: string; bytes: number }>;
  /** Picture file name → the first 16 hex of its SHA-256 */
  pictures: Record<string, string>;
  /** Every help id the copy defines (page ids, aliases, tip and badge ids) */
  ids: string[];
}

/** current.json: the copy this environment shows. */
export interface AdminHelpPointer {
  schema: number;
  app: string;
  commit: string;
  commitDate: string;
  builtAt: string;
  syncedAt: string;
  /** The help.sync job that switched to it */
  jobId: string | null;
  pages: number;
  bundles: Record<AdminHelpLocale, { key: string; sha256: string; bytes: number }>;
  pictures: Record<string, string>;
  previous: { commit: string; syncedAt: string } | null;
}

/** status.json: the last scheduled check of the wiki. */
export interface AdminHelpCheckStatus {
  checkedAt: string;
  etag: string | null;
  result: 'unchanged' | 'queued' | 'error';
  commit: string | null;
  error: string | null;
  /** Scheduled checks in a row that could not read the wiki */
  failures: number;
}

// ── The sync job's steps and progress (Help status, the runbook) ─────────────────────────────────

export const HELP_SYNC_STEPS = ['manifest', 'download', 'check', 'pictures', 'switch'] as const;
export type AdminHelpSyncStep = (typeof HELP_SYNC_STEPS)[number];
export type AdminHelpStepState = 'pending' | 'running' | 'done' | 'skipped' | 'failed';

export interface AdminHelpSyncProgress {
  app: AdminHelpApp;
  steps: { id: AdminHelpSyncStep; state: AdminHelpStepState; detail: string | null; at: string | null }[];
  /** The commit being synced, once the manifest is read */
  commit: string | null;
  /** The commit showing when the run started */
  from: string | null;
  pages: number | null;
  /** Pictures copied so far / to copy */
  pictures: { done: number; total: number } | null;
  /** True when the wiki had nothing new: the run ends after the manifest */
  unchanged: boolean;
  /** A short log of what the run did, newest last */
  log: { at: string; text: string }[];
}

export function emptyHelpSyncProgress(app: AdminHelpApp, from: string | null): AdminHelpSyncProgress {
  return { app, steps: HELP_SYNC_STEPS.map((id) => ({ id, state: 'pending', detail: null, at: null })), commit: null, from, pages: null, pictures: null, unchanged: false, log: [] };
}

// ── The check a copy must pass ───────────────────────────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';

/** Problems with a downloaded manifest (an empty list when it can be used). */
export function checkHelpManifest(raw: unknown, app: AdminHelpApp): string[] {
  if (!isObj(raw)) return ['the manifest is not a JSON object'];
  const out: string[] = [];
  if (raw.schema !== ADMIN_HELP_SCHEMA) out.push(`the manifest's format is ${String(raw.schema)}; this admin reads ${ADMIN_HELP_SCHEMA}`);
  if (raw.app !== app) out.push(`the manifest is for ${String(raw.app)}, not ${app}`);
  if (!isStr(raw.commit) || !/^[0-9a-f]{40}$/.test(raw.commit)) out.push('the manifest names no wiki commit');
  for (const l of ADMIN_HELP_LOCALES) {
    const b = isObj(raw.bundles) ? raw.bundles[l] : null;
    if (!isObj(b) || !isStr(b.file) || !/^[\w.-]+\.json$/.test(b.file) || !isStr(b.sha256) || !/^[0-9a-f]{64}$/.test(b.sha256)) out.push(`the manifest has no ${l} bundle`);
  }
  if (!isObj(raw.pictures) || Object.entries(raw.pictures).some(([k, v]) => !/^[a-z0-9-]+\.(en|ar)\.(desktop|phone)\.(dark|light)\.webp$/.test(k) || !isStr(v) || !/^[0-9a-f]{16}$/.test(v))) out.push('the manifest lists pictures wrongly');
  if (!Array.isArray(raw.ids) || raw.ids.some((x) => !isStr(x))) out.push('the manifest has no id list');
  return out;
}

/**
 * Links in the guide are public input (anyone can open a wiki pull request): only https links leave the
 * admin, and admin links are paths on this admin. Anything else (javascript:, data:, //host, http:) is refused
 * by the sync's check, so it never reaches a page; admin-web's renderer checks again before it links.
 */
export function isSafeHelpUrl(url: unknown): boolean {
  if (typeof url !== 'string' || url.length > 2048 || /[\u0000-\u001f\u007f\s\\]/.test(url)) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password && !!u.hostname;
  } catch {
    return false;
  }
}

export function isSafeAdminPath(path: unknown): boolean {
  return typeof path === 'string' && path.length <= 512 && /^\/(?!\/)[A-Za-z0-9\-._~/?#=&%]*$/.test(path);
}

/** Every unsafe link in a page's text and references (empty when all are safe). */
export function unsafeHelpLinks(page: { body?: unknown; references?: unknown }): string[] {
  const out: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    if (!isObj(node)) return;
    if (node.t === 'link') {
      if (node.to === 'external' && !isSafeHelpUrl(node.url)) out.push(String(node.url).slice(0, 80));
      if (node.to === 'admin' && !isSafeAdminPath(node.path)) out.push(String(node.path).slice(0, 80));
      if (node.to !== 'external' && node.to !== 'admin' && node.to !== 'page' && node.to !== 'term') out.push(`a link to ${String(node.to)}`);
    }
    for (const key of ['c', 'items', 'sub', 'head', 'rows']) if (key in node) visit(node[key]);
  };
  visit(page.body);
  if (Array.isArray(page.references)) for (const r of page.references) if (!isObj(r) || !isSafeHelpUrl(r.url)) out.push(`reference ${isObj(r) ? String(r.id) : '?'}`);
  return out;
}

/** Every help id a bundle defines: pages, aliases, tips and badges. */
export function helpBundleIds(bundle: Pick<AdminHelpBundle, 'pages'>): Set<string> {
  const ids = new Set<string>();
  for (const p of bundle.pages) {
    ids.add(p.id);
    for (const a of p.aliases ?? []) ids.add(a);
    for (const t of Object.keys(p.tips ?? {})) ids.add(t);
    for (const b of p.badges ?? []) ids.add(b);
  }
  return ids;
}

/**
 * Problems with a pair of downloaded bundles: the format, both languages with the same pages, every
 * page's shape, and every help id the admin's code uses (`used`). An empty list: the copy can be shown.
 */
export function checkHelpBundles(bundles: Record<AdminHelpLocale, unknown>, manifest: Pick<AdminHelpManifest, 'app' | 'commit'>, used: readonly string[] = ADMIN_HELP_USED_IDS[manifest.app as AdminHelpApp] ?? []): string[] {
  const out: string[] = [];
  const ids: Record<string, Set<string>> = {};
  for (const l of ADMIN_HELP_LOCALES) {
    const b = bundles[l];
    if (!isObj(b)) {
      out.push(`the ${l} bundle is not a JSON object`);
      continue;
    }
    if (b.schema !== ADMIN_HELP_SCHEMA) out.push(`the ${l} bundle's format is ${String(b.schema)}`);
    if (b.locale !== l) out.push(`the ${l} bundle says it is ${String(b.locale)}`);
    if (b.app !== manifest.app || b.commit !== manifest.commit) out.push(`the ${l} bundle is from another build than the manifest`);
    if (!Array.isArray(b.areas) || !b.areas.length) out.push(`the ${l} bundle has no areas`);
    if (!Array.isArray(b.pages) || !b.pages.length) {
      out.push(`the ${l} bundle has no pages`);
      continue;
    }
    const seen = new Set<string>();
    for (const [i, p] of (b.pages as unknown[]).entries()) {
      const at = `${l} page ${i}`;
      if (!isObj(p) || !isStr(p.id) || !isStr(p.title) || !isStr(p.summary) || !isStr(p.path) || !Array.isArray(p.body) || !Array.isArray(p.headings) || !isObj(p.tips) || !Array.isArray(p.roles)) {
        out.push(`${at} (${isObj(p) ? String(p.id) : '?'}) is missing a field`);
        continue;
      }
      if (!(ADMIN_HELP_KINDS as readonly string[]).includes(String(p.kind))) out.push(`${at} (${p.id}) has an unknown kind ${String(p.kind)}`);
      if (seen.has(p.id)) out.push(`${at}: ${p.id} is there twice`);
      const unsafe = unsafeHelpLinks(p);
      if (unsafe.length) out.push(`${at} (${p.id}) has links this admin will not open: ${unsafe.slice(0, 3).join(', ')}`);
      seen.add(p.id);
      if (out.length > 20) return out;
    }
    ids[l] = helpBundleIds(b as unknown as AdminHelpBundle);
  }
  if (ids.en && ids.ar) {
    const onlyEn = [...ids.en].filter((x) => !ids.ar!.has(x));
    const onlyAr = [...ids.ar].filter((x) => !ids.en!.has(x));
    if (onlyEn.length) out.push(`only in English: ${onlyEn.slice(0, 5).join(', ')}`);
    if (onlyAr.length) out.push(`only in Arabic: ${onlyAr.slice(0, 5).join(', ')}`);
    const missing = used.filter((id) => !ids.en!.has(id));
    if (missing.length) out.push(`help ids this admin uses are missing from the wiki: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ` and ${missing.length - 8} more` : ''}`);
  }
  return out;
}

/** The admin URL of a help page: /help/<its wiki path without the language folder and .md>. */
export function adminHelpHref(page: Pick<AdminHelpPage, 'path'>, anchor?: string | null): string {
  const m = page.path.match(/^help\/[^/]+\/(?:en|ar)\/(.+)\.md$/);
  const slug = m ? m[1] : page.path;
  return `/help/${slug}${anchor ? `#${anchor}` : ''}`;
}

/** The page's slug (`costs/overview`), the inverse of the /help/[...slug] route. */
export function adminHelpSlug(page: Pick<AdminHelpPage, 'path'>): string {
  return adminHelpHref(page).slice('/help/'.length);
}
