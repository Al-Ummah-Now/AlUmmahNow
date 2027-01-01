/**
 * What the review page says about each thing the check found: which one held the video, how sure the check was, where
 * its picture may be read from, and when the player starts. No React, so it is tested on its own.
 */
import { CATEGORY_WEIGHTS, ESCALATE_CATEGORIES, NSFW_IMAGE_CATEGORIES, NSFW_TEXT_CATEGORIES } from '@al-ummah/shared-types';
import { madeOnEarlier, writtenField } from '@/lib/moderation/evidence';
import type { ReviewDetailView, ReviewFindingView, ReviewRowView } from '@/lib/api/review';

const NSFW: readonly string[] = [...NSFW_IMAGE_CATEGORIES, ...NSFW_TEXT_CATEGORIES];
const ESCALATE: readonly string[] = ESCALATE_CATEGORIES;
const weighted = (f: ReviewFindingView) => f.score * (CATEGORY_WEIGHTS[f.category] ?? 0.6);
const highest = (list: ReviewFindingView[]) => list.reduce<ReviewFindingView | null>((top, f) => (!top || weighted(f) > weighted(top) ? f : top), null);

/**
 * The findings the hold rests on. The server names them (`decisive`); for a review from before it did, the strongest
 * one of the kind the hold was for. None when the check passed it, or held it for another reason (it failed, the
 * day's limit), and none for an appeal, whose own reason is the creator's message.
 */
export function decisiveFlags(review: Pick<ReviewRowView, 'hold_cause' | 'route'>, findings: readonly ReviewFindingView[]): Set<string> {
  if (review.route === 'approve') return new Set();
  const named = findings.filter((f) => f.decisive);
  if (named.length) return new Set(named.map((f) => f.id));
  // A recitation is not counted against a video
  const counted = findings.filter((f) => !f.quran_ref);
  const top =
    review.hold_cause === 'nsfw' ? highest(counted.filter((f) => NSFW.includes(f.category)))
    : review.hold_cause === 'escalation' ? highest(counted.filter((f) => ESCALATE.includes(f.category))) ?? highest(counted.filter((f) => f.category === 'minor_present'))
    : review.hold_cause === 'risk' ? highest(counted.filter((f) => weighted(f) > 0))
    : null;
  return new Set(top ? [top.id] : []);
}

/** What held it first, then through the video, then what has no time. */
export function sortFlags(findings: readonly ReviewFindingView[], decisive: ReadonlySet<string>): ReviewFindingView[] {
  const at = (f: ReviewFindingView) => f.at_ms ?? Number.MAX_SAFE_INTEGER;
  return [...findings].sort((a, b) => Number(decisive.has(b.id)) - Number(decisive.has(a.id)) || at(a) - at(b) || b.score - a.score);
}

/** How sure the check was, in words. */
export function sureness(score: number): 'very' | 'fairly' | 'unsure' | 'weak' {
  return score >= 0.85 ? 'very' : score >= 0.6 ? 'fairly' : score >= 0.3 ? 'unsure' : 'weak';
}

/**
 * Where a finding's picture is read from: a stored one through this site, a published one only from `hosts` (our own
 * picture and media hosts). Anything else is never requested: null. `files`: where a private one is loaded from.
 */
export function flagPicture(reviewId: string, stored: string | null, hosts: readonly string[], files?: Readonly<Record<string, string>>): string | null {
  if (!stored) return null;
  const key = files?.[stored] ?? stored;
  if (key.startsWith('review/')) return `/api/review-media/${encodeURIComponent(reviewId)}?${new URLSearchParams({ key })}`;
  const url = URL.canParse(key) ? new URL(key) : null;
  return url && url.protocol === 'https:' && !url.port && !url.username && hosts.includes(url.hostname) ? url.href : null;
}

/** The player starts a little before the words or the picture, so they are heard and seen in context. */
export const LEAD_MS = 3000;

export type FlagTime =
  /** The words' or the picture's own time */
  | { kind: 'exact' | 'about'; from: number; to: number | null; play: number }
  /** Somewhere in the passage that was checked */
  | { kind: 'passage'; from: number; to: number | null; play: number };

export function flagTime(f: ReviewFindingView): FlagTime | null {
  if (f.at_ms === null || !Number.isFinite(f.at_ms)) return null;
  const to = f.end_ms !== null && f.end_ms > f.at_ms ? f.end_ms : null;
  if (f.source === 'transcript' && !f.quote) return { kind: 'passage', from: f.at_ms, to, play: f.at_ms };
  return { kind: f.time_approx ? 'about' : 'exact', from: f.at_ms, to: f.source === 'transcript' ? to : null, play: Math.max(0, f.at_ms - LEAD_MS) };
}

/** An older check kept only this much of a passage. */
const EXCERPT_CHARS = 500;

/** The checked text around the words the finding is about; `cut` when only its start was kept. */
export function flagWords(f: ReviewFindingView): { before: string; quote: string; after: string; cut: boolean } | null {
  const text = f.text ?? '';
  if (!text && !f.quote) return null;
  const at = f.quote ? text.indexOf(f.quote) : -1;
  if (f.quote && at < 0) return { before: '', quote: f.quote, after: '', cut: false };
  if (f.quote) return { before: text.slice(0, at), quote: f.quote, after: text.slice(at + f.quote.length), cut: false };
  return { before: text, quote: '', after: '', cut: text.length >= EXCERPT_CHARS };
}

/** The title, description or tags were changed after this was found in them. */
export function madeBefore(f: ReviewFindingView, now: ReviewDetailView['subject']): boolean {
  if (f.source !== 'metadata' || !now) return false;
  const parts = { title: now.title, description: now.description, tags: now.tags.join(' ') };
  const field = writtenField(f.field);
  // Without the field, the text is of the title, the description and the tags together
  if (field) return madeOnEarlier(f.text ?? f.quote, parts[field]) || (!!f.text && !parts[field]);
  return !!f.quote && madeOnEarlier(f.quote, Object.values(parts).join(' '));
}

export interface ReviewDecisionRow {
  id: string;
  /** This page's own review: no link to itself */
  current: boolean;
  appeal: boolean;
  outcome: 'approve' | 'reject' | 'passed';
  at: string;
  reason: string | null;
  note: string | null;
  decidedBy: ReviewDetailView['history'][number];
}

/** The most reviews admin-api returns for one item. */
export const HISTORY_LIMIT = 20;

/** Every decision among the item's reviews, newest first: a person's, or the check's own pass. */
export function decisionsOf({ review, history }: Pick<ReviewDetailView, 'review' | 'history'>): ReviewDecisionRow[] {
  return history
    .flatMap((h): ReviewDecisionRow[] => {
      const person = h.decision === 'approve' || h.decision === 'reject' ? h.decision : null;
      const passed = !person && h.route === 'approve' && h.mode !== 'shadow' && ['approved', 'post_review'].includes(h.status);
      const at = person ? h.decided_at : passed ? h.checked_at : null;
      if (!at || (!person && !passed)) return [];
      return [{ id: h.id, current: h.id === review.id, appeal: !!h.appeal_of, outcome: person ?? 'passed', at, reason: h.reason_code, note: h.note ?? null, decidedBy: h }];
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}
