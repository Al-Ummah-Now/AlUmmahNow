/**
 * Video categories for the browser (admin-managed since 2026-11-15; wiki
 * AUN-VIDEO-CATEGORIES): api-videos GET /api/categories, already in display
 * order, retired ones flagged. The built-in list (shared-types
 * VIDEO_CATEGORIES) is the value until the first answer and whenever the API
 * cannot be read, so nothing waits on it. One request at a time, read again
 * after a minute (the API's own cache time).
 *
 * The admin can hide the categories from viewers (Features page switch
 * `videoCategories`). The list stays whole, for Studio's pickers; `hidden` says
 * so, and what viewers see reads it (hooks/useVideoCategories.ts useViewerCategories).
 * One rule for every place viewers see: still waiting, nothing is named; no answer (or none in
 * time), the last answer this browser had counts; with none, they are shown, as the API does when
 * it cannot read the switch.
 */
import { CATEGORY_SLUG_PATTERN, VIDEO_CATEGORIES } from '@al-ummah/shared-types';
import { getApiUrl } from '@/lib/runtime-config';
import { browserStorage } from '@/lib/home/sign-in-banner';
import { logger } from '@/lib/logger-client';
import { perTenant } from '@al-ummah/shared-types/per-tenant';

export interface WebVideoCategory {
  value: string;
  label: { en: string; ar: string };
  retired: boolean;
}

export const FALLBACK_CATEGORIES: WebVideoCategory[] = VIDEO_CATEGORIES.map((c) => ({
  value: c.value,
  label: { en: c.label.en, ar: c.label.ar },
  retired: false,
}));

export const CATEGORY_REFRESH_MS = 60_000;
/** What waits for the first answer goes on without it after this long; the answer still counts when it comes */
export const FIRST_ANSWER_WAIT_MS = 1_500;

export interface CategoriesState {
  list: WebVideoCategory[];
  /** From viewers. null while the first answer is on its way */
  hidden: boolean | null;
  /** The first request has ended, with an answer or without, or took longer than FIRST_ANSWER_WAIT_MS */
  read: boolean;
}

const INITIAL: CategoriesState = { list: FALLBACK_CATEGORIES, hidden: null, read: false };
const current = perTenant<CategoriesState>(() => INITIAL);
const inflight = perTenant<Promise<CategoriesState> | null>(() => null);
const lastFetch = perTenant(() => 0);
const listeners = perTenant(() => new Set<(state: CategoriesState) => void>());

/** localStorage: the last answer of the API, for a visit on which it cannot be read */
export const LAST_CATEGORIES_KEY = 'aun:video-categories:v1';

function rememberAnswer(list: WebVideoCategory[], hidden: boolean): void {
  try {
    browserStorage()?.setItem(LAST_CATEGORIES_KEY, JSON.stringify({ result: { categories: list, hidden } }));
  } catch {
    // Storage is blocked or full: a failed read then shows the built-in list
  }
}

/** The state without an answer from the API: what is known already, else this browser's last answer, else shown */
function withoutAnswer(): CategoriesState {
  if (current.value.hidden !== null) return { ...current.value, read: true };
  try {
    const last: unknown = JSON.parse(browserStorage()?.getItem(LAST_CATEGORIES_KEY) ?? 'null');
    const list = parseCategories(last);
    if (list?.length) return { list, hidden: categoriesHidden(last), read: true };
  } catch {
    // Storage is blocked, or not what was written
  }
  return { list: FALLBACK_CATEGORIES, hidden: false, read: true };
}

export function getCachedCategories(): WebVideoCategory[] {
  return current.value.list;
}

export function getCategoriesState(): CategoriesState {
  return current.value;
}

export function subscribeCategories(listener: (state: CategoriesState) => void): () => void {
  listeners.value.add(listener);
  return () => listeners.value.delete(listener);
}

/**
 * The categories of a GET /api/categories answer; null when it is not one. An empty list is an answer (viewers
 * see no categories now), never a reason to show the built-in list.
 */
export function parseCategories(body: unknown): WebVideoCategory[] | null {
  const list = (body as { result?: { categories?: unknown } } | null)?.result?.categories;
  if (!Array.isArray(list)) return null;
  const out = list.flatMap((c): WebVideoCategory[] => {
    const v = c as { value?: unknown; label?: { en?: unknown; ar?: unknown }; retired?: unknown };
    if (typeof v.value !== 'string' || typeof v.label?.en !== 'string' || typeof v.label?.ar !== 'string') return [];
    return [{ value: v.value, label: { en: v.label.en, ar: v.label.ar }, retired: v.retired === true }];
  });
  return out.length || list.length === 0 ? out : null;
}

/** Whether a GET /api/categories answer says viewers see no categories. */
export function categoriesHidden(body: unknown): boolean {
  return (body as { result?: { hidden?: unknown } } | null)?.result?.hidden === true;
}

/** The live list (cached for a minute; the last good list or the built-in one when it cannot be read). */
export function loadCategories(now = Date.now(), fetchImpl?: typeof fetch): Promise<CategoriesState> {
  if (inflight.value) return inflight.value;
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) return Promise.resolve(current.value);
  if (lastFetch.value && now - lastFetch.value < CATEGORY_REFRESH_MS) return Promise.resolve(current.value);
  lastFetch.value = now;
  const publish = (next: CategoriesState) => {
    current.value = next;
    for (const listener of listeners.value) listener(next);
  };
  const limit = current.value.read ? undefined : setTimeout(() => publish(withoutAnswer()), FIRST_ANSWER_WAIT_MS);
  inflight.value = (async () => {
    let next: CategoriesState | null = null;
    try {
      const res = await doFetch(`${getApiUrl()}/api/categories?list=all`);
      const body: unknown = res.ok ? await res.json() : null;
      const list = parseCategories(body);
      if (list) {
        next = { list, hidden: categoriesHidden(body), read: true };
        rememberAnswer(list, next.hidden === true);
      } else {
        logger.warn('Video categories not read; keeping the current list', { status: res.status });
      }
    } catch (error) {
      logger.warn('Video categories not read; keeping the current list', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      clearTimeout(limit);
      inflight.value = null;
    }
    publish(next ?? withoutAnswer());
    return current.value;
  })();
  return inflight.value;
}

/** Tests: back to the built-in list. */
export function resetCategoriesForTests(): void {
  current.value = INITIAL;
  inflight.value = null;
  lastFetch.value = 0;
  listeners.value.clear();
  browserStorage()?.removeItem(LAST_CATEGORIES_KEY);
}

/** A category's label in a language (retired ones keep theirs); null when the value is unknown. */
export function categoryLabelIn(list: readonly WebVideoCategory[], value: string | null | undefined, lang: string): string | null {
  if (!value) return null;
  const found = list.find((c) => c.value === value);
  if (!found) return null;
  return lang === 'ar' ? found.label.ar : found.label.en;
}

/**
 * The options a picker shows: the active categories, plus the current value
 * when it is a retired (or not yet listed) category, so editing other fields keeps it.
 */
export function pickerCategories(list: readonly WebVideoCategory[], current?: string | null): WebVideoCategory[] {
  const active = list.filter((c) => !c.retired);
  if (!current || active.some((c) => c.value === current)) return active;
  const kept = list.find((c) => c.value === current) ?? { value: current, label: { en: current.replace(/_/g, ' '), ar: current.replace(/_/g, ' ') }, retired: true };
  return [...active, kept];
}

/** A category value's shape (any admin-made category; the server checks it exists). */
export function isCategorySlug(value: unknown): value is string {
  return typeof value === 'string' && CATEGORY_SLUG_PATTERN.test(value);
}
