/**
 * AI moderation's side of the shared text check (../text-check): the names of the categories here, what is known about a
 * text, and what people answered about earlier ones.
 */
import { aboutChildren, aiFound, type AiFound, isSevereReviewCategory, MODERATION_SURFACE_SUBJECT, type D1Database, type ModerationScanPayload, type ModerationSurface } from '@al-ummah/shared-types';
import { plainText, type TextAbout, type TextExample } from '../text-check/rules';
import { chatContent, runModel, type AiContext } from './ai';
import type { Ask, Judged } from '../text-check/judge';
import { MODELS } from './pricing';
import { estimateTokens } from './text';

/** The shared rules' categories as they are called in the policies and in the admin */
const HERE: Record<string, string> = { sexual_explicit_language: 'sexual', hate: 'S10', self_harm: 'S11', child_safety: 'S4' };
const THERE: Record<string, string> = { ...Object.fromEntries(Object.entries(HERE).map(([shared, own]) => [own, shared])), S12: 'sexual_explicit_language' };
export const ownCategory = (shared: string): string => HERE[shared] ?? shared;
export const sharedCategory = (own: string): string => THERE[own] ?? own;

const KIND: Record<ModerationSurface, string> = {
  video_metadata: 'title, description and tags of a video',
  video_comment: 'comment on a video',
  community_post: 'post of a channel',
  post_comment: 'comment on a post',
  live_chat: 'message in a live chat',
};

/** Scores as this side keeps them: yes about a child is always one, and what both looks agree on is as high as the surer one. */
export function scoresOf(judged: Judged): Record<string, number> {
  const scores: Record<string, number> = {};
  for (const f of judged.found) {
    const category = ownCategory(f.category);
    scores[category] = Math.max(scores[category] ?? 0, category === 'S4' ? 1 : f.confirmed ? Math.max(f.score, f.firstScore) : f.score);
  }
  return scores;
}

/** From this score of the first look on, a second one is asked. As low as the video review's strictest limit, so that one check serves both. */
export const FIRST_DOUBT = 0.15;

/** What stands, as it is kept with the check. */
export function foundOf(judged: Judged): AiFound[] {
  const scores = scoresOf(judged);
  return judged.found.map((f) => {
    const category = ownCategory(f.category);
    return { category, score: scores[category]!, firstScore: f.firstScore, ...(f.at ? { quote: f.at.quote } : {}), ...(f.field ? { field: f.field } : {}), ...(f.rationale ? { rationale: f.rationale } : {}) };
  });
}

/** The questions go to the model that also translates; what they cost is booked with the scan. */
export const askHere = (ctx: AiContext): Ask => (system, user, maxTokens) =>
  runModel(
    ctx,
    MODELS.extensions,
    {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      max_tokens: maxTokens,
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false },
    },
    estimateTokens(system) + estimateTokens(user),
    () => maxTokens / 2,
  ).then(chatContent);

/** What is known about the text: what it is, the video's category, and the names of the channel and of what it is on. */
export async function aboutText(env: { SEARCH_DB?: unknown }, payload: ModerationScanPayload, onError: (error: unknown) => void): Promise<TextAbout> {
  const about: TextAbout = { kind: KIND[payload.surface], category: payload.about?.category, fields: payload.about?.fields?.map((f) => ({ field: f.field, text: plainText(f.text) })) };
  const db = env.SEARCH_DB as D1Database | undefined;
  // A comment's channelId is the channel its author writes as
  const channelId = payload.surface === 'video_comment' ? undefined : payload.channelId;
  const videoId = payload.surface === 'video_comment' ? payload.parentId : undefined;
  if (!db || !(channelId || videoId)) return about;
  try {
    const { results } = await db
      .prepare("SELECT kind, admin_title AS name FROM content_ownership WHERE (kind = 'channel' AND id = ?) OR (kind = 'video' AND id = ?)")
      .bind(channelId ?? '', videoId ?? '')
      .all<{ kind: string; name: string | null }>();
    for (const row of results ?? []) if (row.name) about[row.kind === 'video' ? 'on' : 'channel'] = row.name;
  } catch (error) {
    onError(error);
  }
  return about;
}

const EACH = 2;
const IN_ALL = 8;
const EXAMPLE_CHARS = 160;

/**
 * The latest answered flags on texts of the same kind whose words are still kept, given one by one before those given for
 * several at once. Never about a child; for what must not get through only "right".
 */
export async function answeredTexts(db: D1Database, payload: ModerationScanPayload): Promise<(categories: string[]) => TextExample[]> {
  const type = MODERATION_SURFACE_SUBJECT[payload.surface];
  const { results } = await db
    .prepare(
      `SELECT subject_type, subject_id, top_category, review_status, found_json FROM (SELECT * FROM moderation_signals WHERE handled_at IS NOT NULL ORDER BY handled_at DESC LIMIT 400)
       WHERE review_status IN ('agreed', 'disagreed') AND found_json IS NOT NULL AND text_hash IS NOT NULL ORDER BY review_bulk, handled_at DESC LIMIT 200`,
    )
    .all<{ subject_type: string; subject_id: string; top_category: string | null; review_status: string; found_json: string }>();
  const all = (results ?? [])
    // Its own answers would tell the check what to say
    .filter((r) => !(r.subject_type === type && r.subject_id === payload.subjectId))
    .flatMap((r) => aiFound(r.found_json).filter((f) => f.quote && f.category === r.top_category).map((f): TextExample => ({ category: sharedCategory(f.category), answer: r.review_status === 'agreed' ? 'right' : 'wrong', quote: f.quote!.slice(0, EXAMPLE_CHARS) })))
    .filter((e) => !aboutChildren(e.category) && (e.answer === 'right' || !isSevereReviewCategory(e.category)));
  return (categories) =>
    categories.flatMap((category) => (['right', 'wrong'] as const).flatMap((answer) => all.filter((e) => e.category === sharedCategory(category) && e.answer === answer).slice(0, EACH))).slice(0, IN_ALL);
}
