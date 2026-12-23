/**
 * The results of the automatic checks in plain words, for the AI moderation pages (docs/admin/QUEUES.md): which list
 * an address asks for, how an item stands, why it was marked and how sure the AI was. Pure, so it is tested alone.
 */
import {
  AI_CHECK_RESULTS,
  AI_QUEUE_SORTS,
  AI_QUEUE_TABS,
  DEFAULT_MODERATION_POLICIES,
  LLAMA_GUARD_CATEGORIES,
  MODERATION_EXTENSION_CATEGORIES,
  MODERATION_SURFACES,
  isolateText,
  type AiCheckResult,
  type AiModerationConfig,
  type AiQueueItem,
  type AiQueueSort,
  type AiQueueTab,
  type ModerationCategory,
} from '@al-ummah/shared-types';
import type { MessageKey, Translator } from '@/i18n/translate';
import { translateDynamic } from '@/i18n/translate';
import { pickParams, type SearchParams } from '@/components/content/query';

export const AI_LANGUAGES = ['ar', 'en', 'other'] as const;
export const AI_CATEGORIES: readonly string[] = [...Object.keys(LLAMA_GUARD_CATEGORIES), ...MODERATION_EXTENSION_CATEGORIES];

/** What needs a person by urgency, everything else newest first. */
export const defaultAiSort = (tab: AiQueueTab): AiQueueSort => (tab === 'action' ? 'priority' : 'newest');

/** The sorts a tab offers: urgency only where something waits. */
export const aiSortsOf = (tab: AiQueueTab): readonly AiQueueSort[] => AI_QUEUE_SORTS.filter((s) => s !== 'priority' || tab === 'action');

/** The page's address before the tabs: its review state and decision, as the tab and the result they are now. */
const OLD_TABS: Record<string, AiQueueTab> = { pending: 'action', agreed: 'history', disagreed: 'history', 'n/a': 'all', any: 'all' };
const OLD_RESULTS: Record<string, AiCheckResult> = { none: 'passed', flag: 'flagged', hide: 'hidden', would_flag: 'recorded', would_hide: 'recorded', skipped: 'not_checked' };

export interface AiListQuery {
  tab: AiQueueTab;
  sort: AiQueueSort;
  page: number;
  /** The filters in use, by their URL names */
  filters: Record<string, string>;
}

export function aiListQuery(raw: SearchParams): AiListQuery {
  const old = pickParams(raw, { review_status: Object.keys(OLD_TABS), decision: Object.keys(OLD_RESULTS), surface: MODERATION_SURFACES });
  const got = pickParams(raw, { tab: AI_QUEUE_TABS, sort: AI_QUEUE_SORTS, page: 'page', q: 'text', type: MODERATION_SURFACES, category: AI_CATEGORIES, language: AI_LANGUAGES, result: AI_CHECK_RESULTS });
  const tab = (got.tab ?? (old.review_status ? OLD_TABS[old.review_status] : old.decision ? 'all' : 'action')) as AiQueueTab;
  const sort = got.sort && aiSortsOf(tab).includes(got.sort as AiQueueSort) ? (got.sort as AiQueueSort) : defaultAiSort(tab);
  const filters: Record<string, string> = {};
  const add = (name: string, value: string | undefined) => {
    if (value) filters[name] = value;
  };
  add('q', got.q);
  add('type', got.type ?? old.surface);
  add('category', got.category);
  add('language', got.language);
  add('result', got.result ?? (old.decision ? OLD_RESULTS[old.decision] : undefined));
  return { tab, sort, page: Number(got.page ?? 1), filters };
}

/** How sure the AI was, in words. */
export function sureness(score: number): MessageKey {
  if (score >= 0.9) return 'ai.sure.very';
  if (score >= 0.75) return 'ai.sure.fairly';
  return score >= 0.5 ? 'ai.sure.little' : 'ai.sure.unsure';
}


type Standing = Pick<AiQueueItem, 'state' | 'reviewStatus' | 'handled' | 'hiddenBy' | 'skipReason'>;

/** The item still waits for a person. */
export const needsPerson = (item: Pick<AiQueueItem, 'reviewStatus' | 'handled'>): boolean => item.reviewStatus === 'pending' && !item.handled;

/** What happened to it: "Left up, waiting for you". */
export function outcomeText(t: Translator, item: Standing): string {
  if (item.state === 'not_checked') return t('ai.outcome.not_checked', { why: translateDynamic(t, 'aiSkip', item.skipReason ?? 'error') });
  if (item.state === 'hidden' && item.hiddenBy === 'ai') return t(needsPerson(item) ? 'ai.outcome.hiddenWaiting' : 'ai.outcome.hiddenByAi');
  return translateDynamic(t, 'ai.outcome', item.state);
}

/** Who looked at it and what they said: "Maryam agreed". Null while nobody has. */
export function handledText(t: Translator, item: Pick<AiQueueItem, 'handled' | 'state' | 'missedCategory'>): string | null {
  if (!item.handled) return null;
  // Isolated: an Arabic name in an English sentence (or the other way round) keeps the sentence's order
  const name = isolateText(item.handled.by?.name ?? t('ai.unknownPerson'));
  // Nothing was found or said that one could agree with: the person only looked
  const outcome = item.state === 'not_checked' ? 'seen' : item.handled.outcome;
  return t(`ai.handled.${outcome}` as MessageKey, { name, reason: translateDynamic(t, 'aiCategory', item.missedCategory ?? '') });
}

/** Why it was marked: "Looks like spam". Null when there is no reason to give (it was not checked). */
export function reasonText(t: Translator, item: Pick<AiQueueItem, 'state' | 'category' | 'answeredBefore'>): string | null {
  if (item.answeredBefore) return t('ai.answeredBefore');
  if (item.state === 'passed') return t('ai.reasonPassed');
  return item.category ? translateDynamic(t, 'aiReason', item.category) : null;
}

/** Where it was written; a video's title and description say that nothing else of the video was read. */
export function whereText(t: Translator, item: Pick<AiQueueItem, 'surface'>): string {
  return item.surface === 'video_metadata' ? t('ai.titleOnly') : translateDynamic(t, 'aiSurface', item.surface);
}

/** The categories the AI hides by itself, and whether some that are on only record. */
export function actingCategories(config: Pick<AiModerationConfig, 'extensionsEnabled' | 'policies'>): { hides: ModerationCategory[]; someRecorded: boolean } {
  const on = (Object.keys(DEFAULT_MODERATION_POLICIES) as ModerationCategory[])
    .filter((category) => config.extensionsEnabled || !(MODERATION_EXTENSION_CATEGORIES as readonly string[]).includes(category))
    .map((category) => ({ category, policy: { ...DEFAULT_MODERATION_POLICIES[category], ...config.policies[category] } }))
    .filter(({ policy }) => policy.enabled && policy.action !== 'none');
  return {
    hides: on.filter(({ policy }) => policy.mode === 'enforce' && policy.action === 'hide').map(({ category }) => category),
    someRecorded: on.some(({ policy }) => policy.mode === 'shadow'),
  };
}
