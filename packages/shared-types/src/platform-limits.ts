/**
 * Platform limits an admin sets (issue #1430; videos admin → Platform settings → Rate limits and
 * Community uploads). Stored by api-videos in R2 global_settings and read with a 30 s cache.
 *
 * Rate limits: each Workers Rate Limiting binding (apps/api-videos wrangler `ratelimits`) keeps its
 * deployed limit as the ceiling: a binding's limit can't change without a deploy. The admin picks a
 * lower per-minute value, and api-videos spends `weight` units of the binding per request, so the
 * binding lets `floor(ceiling / weight)` requests through a minute. Only those values are offered
 * (rateLimitChoices), so what the admin sees is exactly what is enforced. Missing = the ceiling
 * (weight 1), today's behaviour.
 *
 * Community uploads: the largest image and GIF a community post takes, one value each for the API
 * (upload-images.ts, upload-gif.ts) and the composer (web community forms read it from the API).
 * Missing = 5 MB and 10 MB (community-upload-limits.ts COMMUNITY_UPLOAD_LIMITS).
 *
 * Collaborators (AUN-958): how many channels one video can name beside its own. A lowered number takes nobody
 * off, it only stops new invitations. Missing = DEFAULT_MAX_COLLABORATORS.
 *
 * Comment approval (videos admin → Comments → Settings): while on, every new comment and reply on every
 * channel's videos and posts waits for that channel's approval. It is applied when a comment is posted
 * and never written to a video, a channel or its upload defaults. Missing = off.
 */
import { DEFAULT_MAX_COLLABORATORS, MAX_COLLABORATORS_RANGE } from './collaborations';
import { COMMUNITY_UPLOAD_LIMITS, type CommunityUploadLimits } from './community-upload-limits';

export const EDGE_RATE_LIMITS_KEY = 'ops/edge-rate-limits.json';
export const EDGE_RATE_LIMITS_AUDIT_KEY = 'platform:rate-limits';
export const COMMUNITY_UPLOAD_LIMITS_KEY = 'ops/community-upload-limits.json';
export const COMMUNITY_UPLOAD_LIMITS_AUDIT_KEY = 'platform:community-uploads';
export const COLLABORATOR_LIMIT_KEY = 'ops/collaborator-limit.json';
export const COLLABORATOR_LIMIT_AUDIT_KEY = 'platform:collaborators';
export const COMMENT_APPROVAL_KEY = 'ops/comment-approval.json';
export const COMMENT_APPROVAL_AUDIT_KEY = 'platform:comment-approval';
export const PLATFORM_LIMITS_CACHE_MS = 30_000;

/**
 * The bindings an admin may tune, with the per-minute limit each is deployed with (production, stage
 * and QA alike; a test checks the wrangler configs agree). Order = the admin page's order.
 */
export const EDGE_RATE_LIMIT_CEILINGS = {
  COMMENT_LIMITER: 10,
  POST_LIMITER: 5,
  REACTION_LIMITER: 60,
  REPORT_LIMITER: 10,
  UPLOAD_INITIATE_LIMITER: 10,
  SEARCH_LIMITER: 120,
  ATTEST_LIMITER: 20,
  LIVE_CHAT_LIMITER: 30,
  LIVE_VIEWER_LIMITER: 60,
  PRAYER_LIMITER: 60,
} as const;

export type EdgeRateLimitName = keyof typeof EDGE_RATE_LIMIT_CEILINGS;
export const EDGE_RATE_LIMIT_NAMES = Object.keys(EDGE_RATE_LIMIT_CEILINGS) as EdgeRateLimitName[];

/** Most units one request may spend (calls to the binding): bounds the lowest value offered. */
export const EDGE_RATE_LIMIT_MAX_WEIGHT = 10;

/** Per-minute values the binding can enforce exactly under `ceiling`, highest first (weights 1..10). */
export function rateLimitChoices(ceiling: number): number[] {
  const out: number[] = [];
  for (let w = 1; w <= EDGE_RATE_LIMIT_MAX_WEIGHT; w++) {
    const v = Math.floor(ceiling / w);
    if (v >= 1 && !out.includes(v)) out.push(v);
  }
  return out;
}

/** Units of the binding one request spends for `perMinute` (1 when it is the ceiling or not a choice). */
export function rateLimitWeight(ceiling: number, perMinute: number | undefined | null): number {
  if (typeof perMinute !== 'number' || perMinute >= ceiling) return 1;
  for (let w = 1; w <= EDGE_RATE_LIMIT_MAX_WEIGHT; w++) if (Math.floor(ceiling / w) === perMinute) return w;
  return 1;
}

export type EdgeRateLimits = Partial<Record<EdgeRateLimitName, number>>;

export interface EdgeRateLimitsDoc {
  limits: EdgeRateLimits;
  updatedAt: string | null;
  updatedBy: string | null;
}

/**
 * Only known names with an offered value below the ceiling; anything else is dropped (reads as the ceiling,
 * so a value equal to it is not stored: the binding's own limit applies, also once a deploy raises it).
 */
export function normaliseEdgeRateLimits(raw: unknown): EdgeRateLimits {
  const r = (raw ?? {}) as Record<string, unknown>;
  const out: EdgeRateLimits = {};
  for (const name of EDGE_RATE_LIMIT_NAMES) {
    const v = r[name];
    const ceiling = EDGE_RATE_LIMIT_CEILINGS[name];
    if (typeof v === 'number' && v < ceiling && rateLimitChoices(ceiling).includes(v)) out[name] = v;
  }
  return out;
}

/** The first problem with a change (unknown name or a value the binding can't enforce), or null. */
export function edgeRateLimitsProblem(raw: unknown): { name: string; problem: 'unknown_limit' | 'not_a_choice' } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { name: '', problem: 'unknown_limit' };
  for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!(name in EDGE_RATE_LIMIT_CEILINGS)) return { name, problem: 'unknown_limit' };
    if (typeof v !== 'number' || !rateLimitChoices(EDGE_RATE_LIMIT_CEILINGS[name as EdgeRateLimitName]).includes(v)) return { name, problem: 'not_a_choice' };
  }
  return null;
}

export interface EdgeRateLimitRow {
  name: EdgeRateLimitName;
  ceiling: number;
  perMinute: number;
  choices: number[];
}

export interface EdgeRateLimitsView {
  rows: EdgeRateLimitRow[];
  isDefault: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  /** Set by admin-api: super admins (ops:manage) change rate limits */
  canEdit?: boolean;
}

export function edgeRateLimitsView(doc: EdgeRateLimitsDoc | null): EdgeRateLimitsView {
  const limits = doc?.limits ?? {};
  return {
    rows: EDGE_RATE_LIMIT_NAMES.map((name) => {
      const ceiling = EDGE_RATE_LIMIT_CEILINGS[name];
      return { name, ceiling, perMinute: limits[name] ?? ceiling, choices: rateLimitChoices(ceiling) };
    }),
    isDefault: !doc || Object.keys(limits).length === 0,
    updatedAt: doc?.updatedAt ?? null,
    updatedBy: doc?.updatedBy ?? null,
  };
}

// --- Community uploads -------------------------------------------------------

/** Each limit, whole MB: 1 to 25 (under the Worker request body limit). */
export const COMMUNITY_UPLOAD_MB_RANGE = { min: 1, max: 25 } as const;
const MB = 1024 * 1024;
export const COMMUNITY_UPLOAD_DEFAULT_MB = {
  imageMb: COMMUNITY_UPLOAD_LIMITS.imageBytes / MB,
  gifMb: COMMUNITY_UPLOAD_LIMITS.gifBytes / MB,
} as const;

export interface CommunityUploadSizes {
  imageMb: number;
  gifMb: number;
}

export interface CommunityUploadLimitsDoc extends CommunityUploadSizes {
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface CommunityUploadLimitsView extends CommunityUploadSizes {
  isDefault: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  defaults: CommunityUploadSizes;
  range: { min: number; max: number };
  canEdit?: boolean;
}

const wholeMb = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= COMMUNITY_UPLOAD_MB_RANGE.min && v <= COMMUNITY_UPLOAD_MB_RANGE.max;

/** The first field out of range, or null. */
export function communityUploadSizesProblem(raw: unknown): { field: 'imageMb' | 'gifMb' } | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (!wholeMb(r.imageMb)) return { field: 'imageMb' };
  if (!wholeMb(r.gifMb)) return { field: 'gifMb' };
  return null;
}

export function parseCommunityUploadLimitsDoc(raw: unknown): CommunityUploadLimitsDoc | null {
  if (!raw || typeof raw !== 'object' || communityUploadSizesProblem(raw)) return null;
  const r = raw as Record<string, unknown>;
  return {
    imageMb: r.imageMb as number,
    gifMb: r.gifMb as number,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
    updatedBy: typeof r.updatedBy === 'string' ? r.updatedBy : null,
  };
}

export function communityUploadLimitsView(doc: CommunityUploadLimitsDoc | null): CommunityUploadLimitsView {
  return {
    imageMb: doc?.imageMb ?? COMMUNITY_UPLOAD_DEFAULT_MB.imageMb,
    gifMb: doc?.gifMb ?? COMMUNITY_UPLOAD_DEFAULT_MB.gifMb,
    isDefault: !doc,
    updatedAt: doc?.updatedAt ?? null,
    updatedBy: doc?.updatedBy ?? null,
    defaults: { ...COMMUNITY_UPLOAD_DEFAULT_MB },
    range: { ...COMMUNITY_UPLOAD_MB_RANGE },
  };
}

/** The byte limits community-upload-limits.ts callers take. */
export function communityUploadLimitsOf(sizes: CommunityUploadSizes | null | undefined): CommunityUploadLimits {
  if (!sizes) return { ...COMMUNITY_UPLOAD_LIMITS };
  return { imageBytes: sizes.imageMb * MB, gifBytes: sizes.gifMb * MB };
}

// --- Collaborators on a video --------------------------------------------------

export interface CollaboratorLimitDoc {
  max: number;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface CollaboratorLimitView extends CollaboratorLimitDoc {
  isDefault: boolean;
  default: number;
  range: { min: number; max: number };
  canEdit?: boolean;
}

export const isCollaboratorLimit = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= MAX_COLLABORATORS_RANGE.min && (value as number) <= MAX_COLLABORATORS_RANGE.max;

/** The stored limit, or null when there is none that holds. */
export function parseCollaboratorLimitDoc(raw: unknown): CollaboratorLimitDoc | null {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (!isCollaboratorLimit(r.max)) return null;
  return { max: r.max, updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null, updatedBy: typeof r.updatedBy === 'string' ? r.updatedBy : null };
}

export function collaboratorLimitView(doc: CollaboratorLimitDoc | null): CollaboratorLimitView {
  return {
    max: doc?.max ?? DEFAULT_MAX_COLLABORATORS,
    updatedAt: doc?.updatedAt ?? null,
    updatedBy: doc?.updatedBy ?? null,
    isDefault: !doc,
    default: DEFAULT_MAX_COLLABORATORS,
    range: { ...MAX_COLLABORATORS_RANGE },
  };
}

// --- Comment approval --------------------------------------------------------

export interface CommentApprovalDoc {
  required: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface CommentApprovalView extends CommentApprovalDoc {
  canEdit?: boolean;
}

/** The stored switch, or null when it is not one (the reader then holds comments, as for a failed read). */
export function parseCommentApprovalDoc(raw: unknown): CommentApprovalDoc | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.required !== 'boolean') return null;
  return {
    required: r.required,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
    updatedBy: typeof r.updatedBy === 'string' ? r.updatedBy : null,
  };
}

export function commentApprovalView(doc: CommentApprovalDoc | null): CommentApprovalView {
  return { required: doc?.required ?? false, updatedAt: doc?.updatedAt ?? null, updatedBy: doc?.updatedBy ?? null };
}

/** A video's comment setting as it applies: the stricter of its own and the site-wide switch. */
export function effectiveCommentSetting<T extends string>(own: T, approvalRequired: boolean): T | 'held' {
  return approvalRequired && own === 'on' ? 'held' : own;
}
