/**
 * Low-trust author (plan §3): the gate for hiding a charity scam automatically. A charity scam from an
 * established member is only flagged, so a person decides; one from a new or unknown account is hidden
 * (reversibly) until a person looks.
 *
 * Built from author data the platform already keeps, read from the search index (SEARCH_DB):
 *  - account age: the profile's creation time (content_ownership, kind 'profile');
 *  - prior approved content: a published comment or live chat message other than this one;
 *  - membership: a role (owner, admin, editor, moderator) on the channel the text was written on.
 *
 * Low trust = not a member of that channel AND (account younger than 7 days OR no prior approved content).
 * Fail safe: when the facts cannot be read the author is NOT low trust, so the item is flagged for a
 * person instead of hidden.
 */
import type { D1Database, ModerationScanPayload } from '@al-ummah/shared-types';

/** An account younger than this is new (plan §3: "account younger than 7 days"). */
export const LOW_TRUST_ACCOUNT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface AuthorFacts {
  /** Profile creation time (epoch ms), null when there is no profile row. */
  accountCreatedAt: number | null;
  /** A published comment or live chat message other than the one scanned. */
  hasPriorApprovedContent: boolean;
  /** A role on the channel the text was written on (its owner included). */
  channelMember: boolean;
}

/** Pure: whether these facts make the author low trust (see the module comment). */
export function isLowTrust(facts: AuthorFacts, now: number): boolean {
  if (facts.channelMember) return false;
  const newAccount = facts.accountCreatedAt === null || now - facts.accountCreatedAt < LOW_TRUST_ACCOUNT_AGE_MS;
  return newAccount || !facts.hasPriorApprovedContent;
}

export interface TrustEnv {
  SEARCH_DB?: unknown;
}

/** The channel the text was written on: a video comment's video's channel, a live chat stream's channel. */
async function targetChannel(db: D1Database, payload: ModerationScanPayload): Promise<string | null> {
  if (payload.surface === 'video_comment' && payload.parentId) {
    // payload.channelId of a comment is the channel the author comments AS, not the video's
    const row = await db.prepare("SELECT channel_id FROM content_ownership WHERE kind = 'video' AND id = ?").bind(payload.parentId).first<{ channel_id: string | null }>();
    return row?.channel_id ?? null;
  }
  return payload.channelId ?? null;
}

/** Reads the author's facts; null when there is no author or no search index. Throws on a D1 error. */
export async function readAuthorFacts(env: TrustEnv, payload: ModerationScanPayload): Promise<AuthorFacts | null> {
  const db = env.SEARCH_DB as D1Database | undefined;
  const authorId = payload.authorId;
  if (!db || !authorId) return null;
  const channelId = await targetChannel(db, payload);
  const [profile, comment, chat, member] = await Promise.all([
    db.prepare("SELECT created_at FROM content_ownership WHERE kind = 'profile' AND id = ? AND is_deleted = 0").bind(authorId).first<{ created_at: number | null }>(),
    db.prepare("SELECT 1 AS x FROM channel_comments WHERE author_user_id = ? AND status = 'published' AND comment_id <> ? LIMIT 1").bind(authorId, payload.subjectId).first<{ x: number }>(),
    db.prepare("SELECT 1 AS x FROM live_chat_messages WHERE user_id = ? AND status = 'published' AND id <> ? LIMIT 1").bind(authorId, payload.subjectId).first<{ x: number }>(),
    channelId ? db.prepare('SELECT 1 AS x FROM channel_access WHERE channel_id = ? AND user_id = ? LIMIT 1').bind(channelId, authorId).first<{ x: number }>() : Promise.resolve(null),
  ]);
  const created = profile?.created_at;
  return {
    accountCreatedAt: typeof created === 'number' && Number.isFinite(created) && created > 0 ? created : null,
    hasPriorApprovedContent: !!comment || !!chat,
    channelMember: !!member,
  };
}

/** Whether the author is low trust; false (not low trust: a person decides) when it cannot be told. */
export async function authorIsLowTrust(env: TrustEnv, payload: ModerationScanPayload, now: number, onError?: (error: unknown) => void): Promise<boolean> {
  try {
    const facts = await readAuthorFacts(env, payload);
    return facts ? isLowTrust(facts, now) : false;
  } catch (error) {
    onError?.(error);
    return false;
  }
}
