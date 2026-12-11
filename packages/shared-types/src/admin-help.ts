/**
 * The admin guide's synced copy (wiki AUN-ADMIN-HELP "The full admin guide"; owner decisions AH-D3 to
 * AH-D8, 2026-12-09). The help text lives only in AlUmmahNowWiki `help/<app>/{en,ar}/`; the wiki builds
 * help-dist (scripts/help/build.mjs there) and publishes it to its public `help-dist` branch. Each
 * environment's Help sync job (api-videos lib/help/sync.ts, the `help.sync` admin job) copies it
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
/** A help-dist file at one commit of the help-dist branch: never cached stale, never two builds mixed. */
export const adminHelpDistUrlAt = (head: string, app: AdminHelpApp, file: string) => `https://raw.githubusercontent.com/${ADMIN_HELP_REPO}/${head}/${app}/${file}`;
/** The help-dist branch's newest commit (Accept: application/vnd.github.sha answers with the SHA alone). */
export const ADMIN_HELP_DIST_HEAD_URL = `https://api.github.com/repos/${ADMIN_HELP_REPO}/commits/help-dist`;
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
  /** The help-dist branch's commit the check read, and GitHub's ETag for it (a 304 costs nothing) */
  head?: string | null;
  headEtag?: string | null;
  /** Earliest time to retry the GitHub head API after a rate limit, in epoch milliseconds. */
  headRateLimitedUntil?: number;
  /** The manifest's ETag, when the branch head could not be read and the branch file was read instead */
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
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isStrList = (v: unknown, max = 500): v is string[] => Array.isArray(v) && v.length <= max && v.every((x) => isStr(x) && x.length <= 200);
const SHA40 = /^[0-9a-f]{40}$/;
const SHA64 = /^[0-9a-f]{64}$/;
const HASH16 = /^[0-9a-f]{16}$/;
const ANCHOR = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A full git commit SHA (the only form a commit is stored or shown in) */
export const isHelpCommit = (v: unknown): v is string => isStr(v) && SHA40.test(v);
const PICTURE_NAME = /^[a-z0-9-]{1,120}\.(en|ar)\.(desktop|phone)\.(dark|light)\.webp$/;
/** At most this many pictures in one copy (8 per picture: languages × devices × schemes). */
export const ADMIN_HELP_MAX_PICTURES = 2000;
/** Blocks and text nest at most this deep; deeper is refused rather than walked. */
export const ADMIN_HELP_MAX_DEPTH = 32;
const MAX_PROBLEMS = 20;
const PICTURE_FILE = new RegExp(`^pictures/${PICTURE_NAME.source.slice(1)}`);
/** A value from the wiki, shown in a problem: never calls its toString (an object can make that throw). */
const show = (v: unknown, max = 40): string => (typeof v === 'string' ? v.slice(0, max) : typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined ? String(v) : Array.isArray(v) ? 'a list' : typeof v === 'object' ? 'an object' : `a ${typeof v}`);
/** Whether `v` is one of a fixed list of strings (an array like ["page"] is not). */
const isOneOf = (v: unknown, list: readonly string[]): v is string => isStr(v) && list.includes(v);

/** Problems with a downloaded manifest (an empty list when it can be used). Never throws. */
export function checkHelpManifest(raw: unknown, app: AdminHelpApp): string[] {
  try {
    return manifestProblems(raw, app);
  } catch {
    return ['the manifest could not be read'];
  }
}

function manifestProblems(raw: unknown, app: AdminHelpApp): string[] {
  if (!isObj(raw)) return ['the manifest is not a JSON object'];
  const out: string[] = [];
  if (raw.schema !== ADMIN_HELP_SCHEMA) out.push(`the manifest's format is ${show(raw.schema, 20)}; this admin reads ${ADMIN_HELP_SCHEMA}`);
  if (raw.app !== app) out.push(`the manifest is for ${show(raw.app)}, not ${app}`);
  if (!isStr(raw.commit) || !SHA40.test(raw.commit)) out.push('the manifest names no wiki commit');
  if (!isStr(raw.commitDate) || raw.commitDate.length > 40 || Number.isNaN(Date.parse(raw.commitDate))) out.push('the manifest has no commit date');
  if (raw.repo !== ADMIN_HELP_REPO) out.push('the manifest is from another repository');
  if (!isCount(raw.pages) || raw.pages > 10000) out.push('the manifest has no page count');
  for (const l of ADMIN_HELP_LOCALES) {
    const b = isObj(raw.bundles) ? raw.bundles[l] : null;
    if (!isObj(b) || b.file !== `bundle.${l}.json` || !isStr(b.sha256) || !SHA64.test(b.sha256) || !isCount(b.bytes)) out.push(`the manifest has no ${l} bundle`);
  }
  if (!isObj(raw.pictures)) out.push('the manifest lists pictures wrongly');
  else {
    const entries = Object.entries(raw.pictures);
    if (entries.length > ADMIN_HELP_MAX_PICTURES) out.push(`the manifest lists ${entries.length} pictures; at most ${ADMIN_HELP_MAX_PICTURES}`);
    else if (entries.some(([k, v]) => !PICTURE_NAME.test(k) || !isStr(v) || !HASH16.test(v))) out.push('the manifest lists pictures wrongly');
  }
  if (!isStrList(raw.ids, 20000)) out.push('the manifest has no id list');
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
    return u.protocol === 'https:' && !u.username && !u.password && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(u.hostname);
  } catch {
    return false;
  }
}

export function isSafeAdminPath(path: unknown): boolean {
  return typeof path === 'string' && path.length <= 512 && /^\/(?!\/)[A-Za-z0-9\-._~/?#=&%]*$/.test(path);
}

const INLINE_TYPES = new Set(['b', 'i', 'code', 'ref', 'badge', 'link']);
const BLOCK_TYPES = new Set(['h', 'p', 'ul', 'ol', 'quote', 'callout', 'table', 'codeblock']);

/** Problems with inline text: only known nodes, safe links, at most ADMIN_HELP_MAX_DEPTH deep. */
/** `links`: where each link this admin will not open is also collected (unsafeHelpLinks) */
function checkInline(nodes: unknown, depth: number, out: string[], at: string, links: string[] | null = null): void {
  if (out.length >= MAX_PROBLEMS) return;
  if (!Array.isArray(nodes)) return void out.push(`${at}: text is not a list`);
  if (depth > ADMIN_HELP_MAX_DEPTH) return void out.push(`${at}: text is nested more than ${ADMIN_HELP_MAX_DEPTH} deep`);
  for (const n of nodes) {
    if (out.length >= MAX_PROBLEMS) return;
    if (typeof n === 'string') continue;
    if (!isObj(n) || !INLINE_TYPES.has(n.t as string)) return void out.push(`${at}: unknown text node ${isObj(n) ? show(n.t, 20) : show(n, 20)}`);
    if (n.t === 'code') {
      if (!isStr(n.v)) out.push(`${at}: code without text`);
      continue;
    }
    if (n.t === 'ref') {
      if (!isStr(n.id) || !(n.n === null || isCount(n.n))) out.push(`${at}: a citation is malformed`);
      continue;
    }
    if (n.t === 'badge' && !isOneOf(n.tone, ADMIN_HELP_BADGE_TONES)) out.push(`${at}: a badge has an unknown tone`);
    if (n.t === 'link') {
      const ok = n.to === 'page' || n.to === 'term' ? isStr(n.id) && (n.anchor === null || n.anchor === undefined || (isStr(n.anchor) && ANCHOR.test(n.anchor))) : n.to === 'admin' ? isSafeAdminPath(n.path) : n.to === 'external' ? isSafeHelpUrl(n.url) : false;
      if (!ok) {
        const target = show(n.url ?? n.path ?? n.to, 80);
        out.push(`${at}: a link this admin will not open (${target})`);
        links?.push(target);
      }
    }
    checkInline(n.c, depth + 1, out, at, links);
  }
}

/** Problems with a block tree: only known blocks, at most ADMIN_HELP_MAX_DEPTH deep. */
function checkBlocks(blocks: unknown, depth: number, out: string[], at: string, links: string[] | null = null): void {
  if (out.length >= MAX_PROBLEMS) return;
  if (!Array.isArray(blocks)) return void out.push(`${at}: the body is not a list`);
  if (depth > ADMIN_HELP_MAX_DEPTH) return void out.push(`${at}: blocks are nested more than ${ADMIN_HELP_MAX_DEPTH} deep`);
  for (const b of blocks) {
    if (out.length >= MAX_PROBLEMS) return;
    if (!isObj(b) || !BLOCK_TYPES.has(b.t as string)) return void out.push(`${at}: unknown block ${isObj(b) ? show(b.t, 20) : show(b, 20)}`);
    switch (b.t) {
      case 'h':
        if ((b.level !== 2 && b.level !== 3) || !isStr(b.id) || !ANCHOR.test(b.id)) out.push(`${at}: a heading is malformed`);
        checkInline(b.c, depth + 1, out, at, links);
        break;
      case 'p':
        checkInline(b.c, depth + 1, out, at, links);
        break;
      case 'ul':
      case 'ol':
        if (!Array.isArray(b.items)) {
          out.push(`${at}: a list has no items`);
          break;
        }
        for (const it of b.items as unknown[]) {
          if (!isObj(it)) {
            out.push(`${at}: a list item is malformed`);
            break;
          }
          checkInline(it.c, depth + 1, out, at, links);
          if (it.sub !== undefined) {
            if (!isObj(it.sub) || (it.sub.t !== 'ul' && it.sub.t !== 'ol')) out.push(`${at}: a nested list is malformed`);
            else checkBlocks([it.sub], depth + 1, out, at, links);
          }
        }
        break;
      case 'quote':
      case 'callout':
        if (b.t === 'callout' && !isOneOf(b.kind, ADMIN_HELP_CALLOUTS)) out.push(`${at}: a callout has an unknown kind`);
        checkBlocks(b.c, depth + 1, out, at, links);
        break;
      case 'table':
        if (!Array.isArray(b.head) || !Array.isArray(b.rows) || !Array.isArray(b.align)) {
          out.push(`${at}: a table is malformed`);
          break;
        }
        for (const cell of b.head as unknown[]) checkInline(cell, depth + 1, out, at, links);
        for (const row of b.rows as unknown[]) {
          if (!Array.isArray(row)) {
            out.push(`${at}: a table row is malformed`);
            break;
          }
          for (const cell of row) checkInline(cell, depth + 1, out, at, links);
        }
        break;
      case 'codeblock':
        if (!isStr(b.v)) out.push(`${at}: a code block without text`);
        break;
    }
  }
}

/** Every unsafe link in a page's text and references (empty when all are safe). */
export function unsafeHelpLinks(page: { body?: unknown; references?: unknown }): string[] {
  try {
    const links: string[] = [];
    checkBlocks(page.body, 0, [], 'text', links);
    if (Array.isArray(page.references)) for (const r of page.references) if (!isObj(r) || !isSafeHelpUrl(r.url)) links.push(`reference ${isObj(r) ? show(r.id) : '?'}`);
    return links;
  } catch {
    return ['the page could not be read'];
  }
}

/** Problems with one page of a bundle: its fields, its routes and paths, its tree. */
function checkPage(p: unknown, app: string, locale: string, at: string, out: string[]): void {
  if (out.length >= MAX_PROBLEMS) return;
  if (!isObj(p) || !isStr(p.id) || p.id.length > 200 || !isStr(p.title) || !isStr(p.summary)) return void out.push(`${at} is missing its id, title or summary`);
  const where = `${at} (${p.id})`;
  if (!isOneOf(p.kind, ADMIN_HELP_KINDS)) out.push(`${where} has an unknown kind ${show(p.kind, 20)}`);
  if (!isStr(p.area) || p.area.length > 100) out.push(`${where} has no area`);
  if (!isStr(p.path) || p.path.length > 300 || !new RegExp(`^help/${app}/${locale}/([a-z0-9-]+/)*[a-z0-9-]+\\.md$`).test(p.path)) out.push(`${where}: its wiki path is not a help page of ${app} in ${locale}`);
  if (!(p.route === null || p.route === undefined || isSafeAdminPath(p.route))) out.push(`${where}: its route is not a path on this admin`);
  if (!isStrList(p.roles, 10) || !isStrList(p.aliases ?? []) || !isStrList(p.badges ?? []) || !isStrList(p.see_also ?? []) || !isStrList(p.backlinks ?? [], 5000)) out.push(`${where}: roles, aliases, badges, see_also and backlinks must be lists of ids`);
  const u = p.updated;
  if (!isObj(u) || !(u.sha === null || (isStr(u.sha) && SHA40.test(u.sha))) || !(u.pr === null || (isCount(u.pr) && u.pr > 0)) || !(u.date === null || (isStr(u.date) && !Number.isNaN(Date.parse(u.date))))) out.push(`${where}: its last update is malformed`);
  if (!Array.isArray(p.headings) || p.headings.some((h) => !isObj(h) || !isStr(h.id) || !ANCHOR.test(h.id) || !isStr(h.text))) out.push(`${where}: its headings are malformed`);
  if (!isObj(p.tips) || Object.entries(p.tips).some(([k, t]) => k.length > 200 || !isObj(t) || !isStr(t.text) || !isStr(t.anchor) || !isOneOf(t.kind, ADMIN_HELP_TIP_KINDS))) out.push(`${where}: its tips are malformed`);
  if (!Array.isArray(p.references) || p.references.some((r) => !isObj(r) || !isStr(r.id) || !isCount(r.n) || !isStr(r.title) || !isSafeHelpUrl(r.url))) out.push(`${where}: its references are malformed or link where this admin will not open`);
  if (!Array.isArray(p.screenshots)) out.push(`${where}: its pictures are malformed`);
  else
    for (const x of p.screenshots as unknown[]) {
      const files = isObj(x) ? x.files : null;
      if (!isObj(x) || !isStr(x.id) || !isSafeAdminPath(x.route) || !isObj(files) || Object.entries(files).some(([v, f]) => !(ADMIN_HELP_PICTURE_VARIANTS as readonly string[]).includes(v) || !isObj(f) || !isStr(f.file) || !PICTURE_FILE.test(f.file) || !isStr(f.hash) || !HASH16.test(f.hash))) {
        out.push(`${where}: a picture is malformed or its route is not a path on this admin`);
        break;
      }
    }
  checkBlocks(p.body, 0, out, where);
}

/** Every help id a bundle defines: pages, aliases, tips and badges. Only for bundles whose pages passed checkHelpBundles. */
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
 * Problems with a pair of downloaded bundles: the format, every page's fields and tree (only known nodes,
 * links and routes that stay on this admin or go to https pages), both languages with the same ids, and
 * every help id the admin's code uses (`used`). An empty list: the copy can be shown. Never throws, whatever
 * the input: the wiki is public.
 */
export function checkHelpBundles(bundles: Record<AdminHelpLocale, unknown>, manifest: Pick<AdminHelpManifest, 'app' | 'commit'>, used: readonly string[] = ADMIN_HELP_USED_IDS[manifest.app as AdminHelpApp] ?? []): string[] {
  const out: string[] = [];
  try {
    const ids: Record<string, Set<string>> = {};
    for (const l of ADMIN_HELP_LOCALES) {
      const b = bundles[l];
      if (!isObj(b)) {
        out.push(`the ${l} bundle is not a JSON object`);
        continue;
      }
      if (b.schema !== ADMIN_HELP_SCHEMA) out.push(`the ${l} bundle's format is ${show(b.schema, 20)}`);
      if (b.locale !== l) out.push(`the ${l} bundle says it is ${show(b.locale, 20)}`);
      if (b.app !== manifest.app || b.commit !== manifest.commit) out.push(`the ${l} bundle is from another build than the manifest`);
      if (!isObj(b.providers) || !isObj(b.roles)) out.push(`the ${l} bundle's providers or roles are malformed`);
      if (!Array.isArray(b.areas) || !b.areas.length) out.push(`the ${l} bundle has no areas`);
      else if (b.areas.some((a) => !isObj(a) || !isStr(a.id) || !isStr(a.title) || !Array.isArray(a.routes) || !a.routes.every(isSafeAdminPath))) out.push(`the ${l} bundle's areas are malformed or name routes that are not paths on this admin`);
      if (!Array.isArray(b.pages) || !b.pages.length) {
        out.push(`the ${l} bundle has no pages`);
        continue;
      }
      const before = out.length;
      const seen = new Set<string>();
      for (const [i, p] of (b.pages as unknown[]).entries()) {
        checkPage(p, manifest.app, l, `${l} page ${i}`, out);
        if (isObj(p) && isStr(p.id)) {
          if (seen.has(p.id)) out.push(`${l} page ${i}: ${p.id} is there twice`);
          seen.add(p.id);
        }
        if (out.length >= MAX_PROBLEMS) return out;
      }
      // Only pages that passed have ids worth comparing
      if (out.length === before) ids[l] = helpBundleIds(b as unknown as AdminHelpBundle);
    }
    if (ids.en && ids.ar) {
      const onlyEn = [...ids.en].filter((x) => !ids.ar!.has(x));
      const onlyAr = [...ids.ar].filter((x) => !ids.en!.has(x));
      if (onlyEn.length) out.push(`only in English: ${onlyEn.slice(0, 5).join(', ')}`);
      if (onlyAr.length) out.push(`only in Arabic: ${onlyAr.slice(0, 5).join(', ')}`);
      const missing = used.filter((id) => !ids.en!.has(id));
      if (missing.length) out.push(`help ids this admin uses are missing from the wiki: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ` and ${missing.length - 8} more` : ''}`);
    }
  } catch (error) {
    out.push(`the copy could not be read: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}`);
  }
  return out;
}

/** The admin URL of a help page: /help/<its wiki path without the language folder and .md>. */
export function adminHelpHref(page: Pick<AdminHelpPage, 'path'>, anchor?: string | null): string {
  // help/<app>/<en|ar>/<slug>.md, split rather than matched (the path is wiki input)
  const parts = page.path.split('/');
  const inner = parts.slice(3).join('/');
  const slug = parts.length > 3 && parts[0] === 'help' && (parts[2] === 'en' || parts[2] === 'ar') && inner.endsWith('.md') && inner.length > 3 ? inner.slice(0, -3) : page.path;
  return `/help/${slug}${anchor ? `#${anchor}` : ''}`;
}

/** The page's slug (`costs/overview`), the inverse of the /help/[...slug] route. */
export function adminHelpSlug(page: Pick<AdminHelpPage, 'path'>): string {
  return adminHelpHref(page).slice('/help/'.length);
}
