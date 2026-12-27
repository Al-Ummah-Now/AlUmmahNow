/**
 * The Features page's model, kept apart from React so grouping, search, notes, the confirm decision
 * and the two-admins conflict are tested without a browser (test/features-page.test.ts).
 * Wiki AUN-FEATURES §2.2 (dependencies) and §3 (the page).
 */
import { FEATURE_GROUPS, dependantsOf, featureDefinition, isFeatureKey, type FeatureDefinition, type FeatureGroup, type FeatureKey, type FeatureText } from '@al-ummah/shared-types';
import type { FeatureItem } from '@/lib/api/features';
import type { Locale } from '@/i18n/config';
import { SETTINGS_REGISTRY, type SettingDefinition } from '@/lib/settings-relations';

export interface FeatureRow {
  item: FeatureItem;
  def: FeatureDefinition;
}

export interface FeatureGroupView {
  id: FeatureGroup;
  rows: FeatureRow[];
}

/** Folds case, Arabic letter variants and diacritics, so «أ» finds «ا» and "uploads" finds "Uploads". */
export function foldSearch(text: string): string {
  return text
    .toLocaleLowerCase('en')
    .normalize('NFKD')
    .replace(/[̀-ًͯ-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when every word of the query is in the feature's name, line or help text, in the page's language. */
export function matchesSearch(def: FeatureDefinition, query: string, locale: Locale): boolean {
  const words = foldSearch(query).split(' ').filter(Boolean);
  if (words.length === 0) return true;
  const haystack = foldSearch(`${def.name[locale]} ${def.line[locale]} ${def.help[locale]}`);
  return words.every((w) => haystack.includes(w));
}

/** The filters beside the search. A feature is On or Off as people have it now; Needs attention overlaps both. */
export const FEATURE_FILTERS = ['all', 'on', 'off', 'attention'] as const;
export type FeatureFilter = (typeof FEATURE_FILTERS)[number];

/** Someone has something to do: it is on but waits for another switch or for setup, or a change waits for approval. */
export function needsAttention(item: FeatureItem): boolean {
  return switchWords(item) === 'waiting' || needsSetup(item) || !!item.pending;
}

function needsSetup(item: FeatureItem): boolean {
  return item.enabled && !item.ready && !item.envOverride;
}

export function matchesFilter(item: FeatureItem, filter: FeatureFilter): boolean {
  switch (filter) {
    case 'on':
      return item.effective;
    case 'off':
      return !item.effective;
    case 'attention':
      return needsAttention(item);
    default:
      return true;
  }
}

/** How many features each filter shows with this search. */
export function filterCounts(items: readonly FeatureItem[], query = '', locale: Locale = 'en'): Record<FeatureFilter, number> {
  const found = items.filter((i) => matchesSearch(featureDefinition(i.key), query, locale));
  return Object.fromEntries(FEATURE_FILTERS.map((f) => [f, found.filter((i) => matchesFilter(i, f)).length])) as Record<FeatureFilter, number>;
}

/**
 * The rows in registry order, grouped in FEATURE_GROUPS order; groups with nothing to show are left out.
 * `held` (the rows shown when a switch was pressed) replaces the filter and search, so the row that was
 * pressed, and the ones around it, stay where they are until the admin picks a filter or searches again.
 */
export function groupFeatures(items: readonly FeatureItem[], query = '', locale: Locale = 'en', filter: FeatureFilter = 'all', held: ReadonlySet<FeatureKey> | null = null): FeatureGroupView[] {
  const rows = items
    .map((item) => ({ item, def: featureDefinition(item.key) }))
    .filter((r) => (held ? held.has(r.item.key) : matchesFilter(r.item, filter) && matchesSearch(r.def, query, locale)));
  return FEATURE_GROUPS.map((id) => ({ id, rows: rows.filter((r) => r.def.group === id) })).filter((g) => g.rows.length > 0);
}

export interface GroupOverview {
  id: FeatureGroup;
  on: number;
  total: number;
  attention: number;
}

/** The overview cards: every group with what is on and what needs attention, whatever is searched or filtered. */
export function groupOverview(items: readonly FeatureItem[]): GroupOverview[] {
  return FEATURE_GROUPS.map((id) => {
    const own = items.filter((i) => featureDefinition(i.key).group === id);
    return { id, on: own.filter((i) => i.effective).length, total: own.length, attention: own.filter(needsAttention).length };
  }).filter((g) => g.total > 0);
}

/** The group heading's DOM id, and its #anchor. Prefixed: a feature has the same word as its id (`live`). */
export const groupAnchor = (id: FeatureGroup) => `features-group-${id}`;

/** The feature a deep link names (/features#captionsTranscribe, ?focus=captionsTranscribe), if it is one of the rows. */
export function linkedFeature(anchor: string | null, items: readonly Pick<FeatureItem, 'key'>[]): FeatureKey | null {
  return anchor && isFeatureKey(anchor) && items.some((i) => i.key === anchor) ? anchor : null;
}

/** The registered setting a `settingsHref` or `setupHref` (route#anchor) opens; null when there is none. */
export function settingForHref(href: string | null | undefined): SettingDefinition | null {
  if (!href) return null;
  const [route, anchor = ''] = href.split('#');
  return Object.values(SETTINGS_REGISTRY).find((d) => d.route === route && d.anchor === anchor) ?? null;
}

/**
 * The feature's own settings section. The pipelines of the jobs dashboard's actions are chosen on the
 * live dashboard, which is only there while its own switch is on: no link to a section that isn't shown.
 */
export function featureSettings(item: FeatureItem): SettingDefinition | null {
  if (item.key === 'jobsDashboardActions' && item.blockedBy.length > 0) return null;
  return settingForHref(featureDefinition(item.key).settingsHref);
}

/** What the state reads in words next to the switch. `waiting`: switched on, but off while something it needs is off. */
export type SwitchWords = 'on' | 'off' | 'waiting' | 'envOff';

export function switchWords(item: FeatureItem): SwitchWords {
  if (item.envOverride) return 'envOff';
  if (!item.enabled) return 'off';
  return item.effective ? 'on' : 'waiting';
}

export type FeatureNote =
  /** On, but off for people while these are off */
  | { kind: 'blocked'; by: FeatureKey[] }
  /** Off, and switching it on does nothing until these are on */
  | { kind: 'needsFirst'; by: FeatureKey[] }
  | { kind: 'needsSetup'; note: string | null; href: string | null }
  | { kind: 'envOverride' }
  | { kind: 'parked'; count: number };

/** The notes under a row's name and line, always in view, most important first (wiki §3). */
export function featureNotes(item: FeatureItem, locale: Locale): FeatureNote[] {
  const def = featureDefinition(item.key);
  const notes: FeatureNote[] = [];
  if (item.envOverride) notes.push({ kind: 'envOverride' });
  if (item.blockedBy.length > 0) notes.push({ kind: item.enabled ? 'blocked' : 'needsFirst', by: [...item.blockedBy] });
  if (needsSetup(item)) notes.push({ kind: 'needsSetup', note: sentencePart(item.setupNote?.[locale]), href: def.setupHref ?? null });
  if (item.parked > 0) notes.push({ kind: 'parked', count: item.parked });
  return notes;
}

/** Whether switching to `next` asks first (the entry's `confirm`), or acts at once with Undo. */
export function needsConfirm(def: Pick<FeatureDefinition, 'confirm'>, next: boolean): boolean {
  switch (def.confirm) {
    case 'both':
      return true;
    case 'off':
      return !next;
    case 'on':
      return next;
    default:
      return false;
  }
}

export interface ConfirmContent {
  key: FeatureKey;
  next: boolean;
  /** Features that go dark with this one (switching off only) */
  dependants: FeatureKey[];
  /** The owner's 2026-11-22 decision on caption downloads, said in the dialog */
  ownerDecision: boolean;
}

export function confirmContent(key: FeatureKey, next: boolean): ConfirmContent {
  return { key, next, dependants: next ? [] : dependantsOf(key), ownerDecision: key === 'viewerCaptionDownload' };
}

/** Why a row can't be switched by this admin, or null when it can. */
export type LockReason = 'envOverride' | 'superAdminOnly' | 'readOnly' | null;

export function lockReason(item: FeatureItem, canManage: boolean): LockReason {
  if (item.canToggle) return null;
  if (item.envOverride) return 'envOverride';
  if (canManage && featureDefinition(item.key).toggle === 'superAdmin') return 'superAdminOnly';
  return 'readOnly';
}

/**
 * A row after a refused write (409 feature_changed): admin-api sends the stored value and version now
 * (not who changed it), so the switch shows the real value at once and the page then reloads the
 * rows for the rest. Without `current` nothing changes here and the reload does it all.
 */
export function applyConflict(items: readonly FeatureItem[], key: FeatureKey, current: { enabled: boolean; version: number } | null): FeatureItem[] {
  if (!current) return [...items];
  return applyWrite(items, key, current.enabled, current.version, null, null);
}

/** A successful write applied to the list (Undo included). */
export function applyWrite(items: readonly FeatureItem[], key: FeatureKey, enabled: boolean, version: number, by: { id: string; name: string | null } | null, at: string | null): FeatureItem[] {
  const stored = Object.fromEntries(items.map((i) => [i.key, i.key === key ? enabled : i.enabled])) as Record<FeatureKey, boolean>;
  return items.map((i) => {
    const blocked = featureDefinition(i.key).requires.filter((r) => !effectiveOf(r, stored));
    const next = i.key === key ? { ...i, enabled, version, updatedAt: at ?? i.updatedAt, updatedBy: by ?? i.updatedBy } : i;
    return { ...next, blockedBy: blocked, effective: next.enabled && blocked.length === 0 && !next.envOverride };
  });
}

function effectiveOf(key: FeatureKey, stored: Record<FeatureKey, boolean>, seen = new Set<FeatureKey>()): boolean {
  if (seen.has(key)) return false;
  seen.add(key);
  return Boolean(stored[key]) && featureDefinition(key).requires.every((r) => effectiveOf(r, stored, seen));
}

/** Header summary: how many are off for people right now. */
export function offCount(items: readonly FeatureItem[]): number {
  return items.filter((i) => !i.effective).length;
}

/** The sentence under the switch, in the page's language; `fallback` (a message key's text) when no reason came. */
export function preconditionText(reason: FeatureText | null, locale: Locale, fallback: string): string {
  return reason?.[locale]?.trim() || fallback;
}

/** A setup note goes inside our own sentence, which ends it: admin-api's notes end with «.», so drop it (never "budget.."). */
export function sentencePart(note: string | null | undefined): string | null {
  const trimmed = note?.trim().replace(/[.。؛!]+$/u, '').trim();
  return trimmed ? trimmed : null;
}

/**
 * After the rows are refreshed, a "Sent for approval" notice whose row no longer has a change waiting
 * (approved or rejected meanwhile) goes away; every other notice stays. Returns the same object when
 * nothing changes, so React skips the update.
 */
export function clearDecidedNotices<M extends { kind: string }>(messages: Partial<Record<FeatureKey, M>>, items: Pick<FeatureItem, 'key' | 'pending'>[]): Partial<Record<FeatureKey, M>> {
  const waiting = new Set(items.filter((i) => i.pending).map((i) => i.key));
  let changed = false;
  const out: Partial<Record<FeatureKey, M>> = {};
  for (const [key, message] of Object.entries(messages) as [FeatureKey, M][]) {
    if (message.kind === 'pending' && !waiting.has(key)) changed = true;
    else out[key] = message;
  }
  return changed ? out : messages;
}
