/**
 * Creator tiers: who may upload and create channels, and within which limits
 * (packages/shared-types/src/creator-tiers.ts, migrations/search/0009).
 *
 * - Every account has a stored tier (owner, 2026-11-15): the invite's tier, or
 *   the default written at sign-up (writeSignupTier; the default, picked on
 *   Tiers, is only what new sign-ups get). Shipped default: Free, the minimum
 *   (never deletable), whose flags allow no uploads and no channel creation.
 *   An account without a row (before the Free backfill) is treated as Free.
 * - A tier: its capability flags (uploads, channels), its upload limits
 *   and channel limit; `unlimited` has none and allows everything.
 * - The videos "Super Admin" role: always Unlimited, no row needed.
 * - An upload to a channel runs under the channel OWNER's tier and counts
 *   against the owner's limits, so a channel's managers and editors work
 *   under one creator tier.
 *
 * Assignments are read from D1 on every call (no cache), so assigning or
 * removing a tier applies to the next request, without signing in again.
 * Tier definitions fall back to the shipped defaults when their row is
 * missing; an assignment that cannot be read is an error (the caller fails
 * closed with 503), never a silent grant or a silent refusal.
 */
import {
	CREATOR_TIER_BOUNDS,
	CREATOR_TIER_SOURCES,
	CREATOR_TIER_TEXT,
	DEFAULT_CREATOR_TIER,
	DEFAULT_MEMBER_TIER,
	DEFAULT_TIER_ID,
	DEFAULT_UNLIMITED_TIER,
	NO_DEFAULT_TIER,
	SIGNUP_TIER_ASSIGNER,
	TIER_LIVE_CAPABILITIES,
	TIER_RANK_STEP,
	UPLOAD_BATCH_FILES_CEILING,
	type TierLiveCapability,
	tierRank,
	type CreatorTier,
	type CreatorTierVia,
	type DefaultTierId,
	type CreatorTierAssignment,
	type CreatorTierSource,
	isSuperAdmin as isSuperAdminRole,
	ownershipTombstone,
	dueClause,
	type PurgeDue,
} from '@al-ummah/shared-types';

import { logger } from './logger';

const SHIPPED_TIERS: CreatorTier[] = [
	{ ...DEFAULT_MEMBER_TIER, updatedAt: null, updatedBy: null },
	{ ...DEFAULT_CREATOR_TIER, updatedAt: null, updatedBy: null },
	{ ...DEFAULT_UNLIMITED_TIER, updatedAt: null, updatedBy: null },
];

/** The videos "Super Admin" role (the shared role check, packages/shared-types roles.ts). */
export const isSuperAdmin = (roles: readonly string[] | undefined | null) => isSuperAdminRole(roles);

export class CreatorTierError extends Error {
	constructor(readonly status: number, readonly code: string, message = code, readonly details?: Record<string, unknown>) {
		super(message);
	}
}

interface TierRow {
	id: string;
	name: string;
	unlimited: number;
	per_hour: number;
	per_day: number;
	max_concurrent: number;
	max_channels: number | null;
	caption_minutes_month?: number | null;
	import_counts_limits?: number | null;
	audio_tracks_per_video?: number | null;
	recitation_metadata?: number | null;
	notes_max?: number | null;
	support_receive?: number | null;
	agent_access?: number | null;
	channel_design?: number | null;
	shorts_extract_per_month?: number | null;
	shorts_suggest_hours_per_month?: number | null;
	shorts_suggest_auto_hours_per_month?: number | null;
	max_file_mb?: number | null;
	max_duration_minutes?: number | null;
	max_batch_files?: number | null;
	agent_requests_per_minute?: number | null;
	agent_writes_per_day?: number | null;
	live?: number | null;
	live_hours_month?: number | null;
	live_max_concurrent?: number | null;
	live_max_stream_minutes?: number | null;
	live_chat?: number | null;
	live_premieres?: number | null;
	live_events?: number | null;
	uploads?: number | null;
	channels?: number | null;
	requestable?: number | null;
	hidden?: number | null;
	sort_order?: number | null;
	name_ar?: string | null;
	description?: string | null;
	description_ar?: string | null;
	updated_at: string | null;
	updated_by: string | null;
}

function liveFields(row: TierRow): Pick<CreatorTier, 'live' | 'liveHoursMonth' | 'liveMaxConcurrent' | 'liveMaxStreamMinutes'> {
	const shipped = row.id === DEFAULT_UNLIMITED_TIER.id ? DEFAULT_UNLIMITED_TIER : row.id === DEFAULT_CREATOR_TIER.id ? DEFAULT_CREATOR_TIER : null;
	if (row.live === undefined || row.live === null) {
		return shipped
			? { live: shipped.live, liveHoursMonth: shipped.liveHoursMonth, liveMaxConcurrent: shipped.liveMaxConcurrent, liveMaxStreamMinutes: shipped.liveMaxStreamMinutes }
			: { live: false, liveHoursMonth: DEFAULT_CREATOR_TIER.liveHoursMonth, liveMaxConcurrent: DEFAULT_CREATOR_TIER.liveMaxConcurrent, liveMaxStreamMinutes: DEFAULT_CREATOR_TIER.liveMaxStreamMinutes };
	}
	return {
		live: Number(row.live) === 1,
		liveHoursMonth: Number(row.live_hours_month) || DEFAULT_CREATOR_TIER.liveHoursMonth,
		liveMaxConcurrent: Number(row.live_max_concurrent) || DEFAULT_CREATOR_TIER.liveMaxConcurrent,
		liveMaxStreamMinutes: Number(row.live_max_stream_minutes) || DEFAULT_CREATOR_TIER.liveMaxStreamMinutes,
	};
}

/** Set on the tier itself only; NULL follows `live` (wiki E17 §3.2). */
function liveCapabilityFields(row: TierRow): Partial<Pick<CreatorTier, TierLiveCapability>> {
	const out: Partial<Pick<CreatorTier, TierLiveCapability>> = {};
	for (const [field, value] of [['liveChat', row.live_chat], ['livePremieres', row.live_premieres], ['liveEvents', row.live_events]] as const) {
		if (value !== undefined && value !== null) out[field] = Number(value) === 1;
	}
	return out;
}
/** A flag column; before migration 0063 the columns are missing, so the shipped default applies. */
const flag = (value: number | null | undefined, fallback: boolean) => (value === null || value === undefined ? fallback : Number(value) === 1);

function toTier(row: TierRow): CreatorTier {
	const shipped = SHIPPED_TIERS.find((t) => t.id === row.id);
	return {
		id: row.id,
		name: row.name,
		nameAr: row.name_ar ?? shipped?.nameAr ?? null,
		description: row.description ?? null,
		descriptionAr: row.description_ar ?? null,
		unlimited: Number(row.unlimited) === 1,
		uploads: flag(row.uploads, shipped?.uploads ?? true),
		channels: flag(row.channels, shipped?.channels ?? true),
		requestable: flag(row.requestable, shipped?.requestable ?? false),
		hidden: flag(row.hidden, false),
		sortOrder: row.sort_order === null || row.sort_order === undefined ? shipped?.sortOrder ?? 50 : Number(row.sort_order),
		perHour: Number(row.per_hour),
		perDay: Number(row.per_day),
		maxConcurrent: Number(row.max_concurrent),
		maxChannels: row.max_channels === null || row.max_channels === undefined ? null : Number(row.max_channels),
		captionMinutesMonth: Number(row.caption_minutes_month ?? 0) || 0,
		// Migration 0041: YouTube imports count against the upload limits unless the tier says otherwise
		importCountsAgainstLimits: row.import_counts_limits === undefined || row.import_counts_limits === null ? true : Number(row.import_counts_limits) === 1,
		audioTracksPerVideo: Number(row.audio_tracks_per_video ?? 0) || 0,
		recitationMetadata: flag(row.recitation_metadata, shipped?.recitationMetadata ?? true),
		// Migration 0115 (creator support, MEM-D5): owners on this tier may receive support
		supportReceive: flag(row.support_receive, false),
		// Rows from before migration 0060 have no live columns: the shipped tier's defaults
		...liveFields(row),
		...liveCapabilityFields(row),
		// Rows from before migration 0095 have no notes column: the shipped tier's limit, else 1000
		notesMax: row.notes_max === undefined ? (shipped ? shipped.notesMax ?? null : 1000) : row.notes_max === null ? null : Number(row.notes_max),
		// Migration 0143 (AUN-AGENTS): off unless the tier says so; empty limits = AGENT_DEFAULT_LIMITS
		agentAccess: flag(row.agent_access, false),
		// Migration 0146 (AUN-CHANNEL-DESIGN CD-D1): off unless the tier says so (Unlimited implies it)
		channelDesign: flag(row.channel_design, false),
		// Migration 0152 (AUN-SHORTS-EXTRACT §9, AUN-SHORTS-SUGGEST §10): 0 (hidden) unless the tier says otherwise
		shortsExtractPerMonth: Number(row.shorts_extract_per_month ?? 0) || 0,
		shortsSuggestHoursPerMonth: Number(row.shorts_suggest_hours_per_month ?? 0) || 0,
		shortsSuggestAutoHoursPerMonth: Number(row.shorts_suggest_auto_hours_per_month ?? 0) || 0,
		// Migration 0155 (#1429): no size or length limit and a full batch unless the tier says otherwise
		maxFileMb: row.max_file_mb === null || row.max_file_mb === undefined ? null : Number(row.max_file_mb),
		maxDurationMinutes: row.max_duration_minutes === null || row.max_duration_minutes === undefined ? null : Number(row.max_duration_minutes),
		maxBatchFiles: row.max_batch_files === null || row.max_batch_files === undefined ? UPLOAD_BATCH_FILES_CEILING : Number(row.max_batch_files),
		agentRequestsPerMinute: row.agent_requests_per_minute === null || row.agent_requests_per_minute === undefined ? null : Number(row.agent_requests_per_minute),
		agentWritesPerDay: row.agent_writes_per_day === null || row.agent_writes_per_day === undefined ? null : Number(row.agent_writes_per_day),
		updatedAt: row.updated_at ?? null,
		updatedBy: row.updated_by ?? null,
	};
}

/**
 * Every tier definition. A shipped tier whose row is missing (or D1 errors)
 * uses its default, so the limits never disappear.
 */
export async function readTiers(db: D1Database): Promise<CreatorTier[]> {
	let rows: TierRow[] = [];
	try {
		// A soft-deleted tier (migration 0016) is neither listed nor assignable; it is in the admin's Recently deleted
		rows = (await db.prepare('SELECT * FROM creator_tiers WHERE deleted_at IS NULL').all<TierRow>()).results ?? [];
	} catch {
		rows = [];
	}
	const tiers = rows.map(toTier);
	for (const shipped of SHIPPED_TIERS) if (!tiers.some((t) => t.id === shipped.id)) tiers.push(shipped);
	return tiers.sort((a, b) => tierRank(a) - tierRank(b) || a.name.localeCompare(b.name));
}

export async function readTier(db: D1Database, id: string): Promise<CreatorTier | null> {
	return (await readTiers(db)).find((t) => t.id === id) ?? null;
}

interface AssignmentRow {
	user_id: string;
	tier_id: string;
	source: string;
	assigned_by: string;
	assigned_at: string;
}

const toAssignment = (row: AssignmentRow): CreatorTierAssignment => ({
	userId: row.user_id,
	tierId: row.tier_id,
	source: (CREATOR_TIER_SOURCES as readonly string[]).includes(row.source) ? (row.source as CreatorTierSource) : 'admin',
	assignedBy: row.assigned_by,
	assignedAt: row.assigned_at,
});

/** The user's assignment, or null. Throws when D1 cannot answer. */
export async function readAssignment(db: D1Database, userId: string): Promise<CreatorTierAssignment | null> {
	const row = await db.prepare('SELECT * FROM creator_tier_assignments WHERE user_id = ?').bind(userId).first<AssignmentRow>();
	return row ? toAssignment(row) : null;
}

/** Whether an admin put the person on a tier that is sold. Not the tier a new account or a super admin gets by itself. */
export async function hasGivenPaidTier(db: D1Database, userId: string): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT 1 AS x FROM creator_tier_assignments a JOIN billing_prices p ON p.tier_id = a.tier_id AND p.active = 1 AND p.amount > 0
			 WHERE a.user_id = ? AND a.source = 'admin' AND a.assigned_by NOT IN (?, ?) LIMIT 1`,
		)
		.bind(userId, SUPER_ADMIN_ASSIGNER, SIGNUP_TIER_ASSIGNER)
		.first();
	return !!row;
}

export async function readAssignments(db: D1Database, userIds: string[]): Promise<Map<string, CreatorTierAssignment>> {
	if (!userIds.length) return new Map();
	const { results } = await db
		.prepare('SELECT * FROM creator_tier_assignments WHERE user_id IN (SELECT value FROM json_each(?))')
		.bind(JSON.stringify(userIds))
		.all<AssignmentRow>();
	return new Map((results ?? []).map((r) => [r.user_id, toAssignment(r)]));
}

/** Whose tier and limits apply to a request, and why. */
export interface ResolvedCreator {
	/** The user whose tier applies and whose counters move (the channel owner for a channel upload) */
	subjectId: string;
	/**
	 * The tier that applies: the stored one, Unlimited for a super admin, or
	 * Free when no row is stored yet ('none'). Callers check its flags
	 * (tierAllowsUploads / tierAllowsChannels), never just presence.
	 */
	tier: CreatorTier | null;
	via: CreatorTierVia;
	/** When the stored tier was set (via 'tier' only): Settings › Tier's "Since {date}" */
	since?: string;
}

const DEFAULT_TIER_KEY = 'default_tier_id';

/**
 * The default tier id. Before migration 0065 (no row), without the row, or
 * with the retired 'none' value it is the shipped default, Free: exactly what
 * no assignment meant before. Throws when D1 cannot answer otherwise.
 */
export async function readDefaultTierId(db: D1Database): Promise<DefaultTierId> {
	try {
		const row = await db.prepare('SELECT value FROM creator_tier_settings WHERE key = ?').bind(DEFAULT_TIER_KEY).first<{ value: string }>();
		return row?.value && row.value !== NO_DEFAULT_TIER ? row.value : DEFAULT_TIER_ID;
	} catch (error) {
		if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return DEFAULT_TIER_ID;
		throw error;
	}
}

/**
 * The tier new sign-ups get. A default whose tier is gone (deleteTier refuses
 * that) falls back to Free, the minimum, never to more.
 */
export async function readDefaultTier(db: D1Database): Promise<CreatorTier | null> {
	const id = await readDefaultTierId(db);
	return (await readTier(db, id)) ?? (await readTier(db, DEFAULT_TIER_ID));
}

/** No stored row (before the Free backfill): Free, the minimum. Never the current default, which is for new sign-ups only. */
async function resolveUnassigned(db: D1Database, subjectId: string): Promise<ResolvedCreator> {
	return { subjectId, tier: await readTier(db, DEFAULT_TIER_ID), via: 'none' };
}

/**
 * Writes the current default tier to a new account (sign-up), unless it
 * already has a tier (an invite's, an admin's, a super admin's). Changing the
 * default later never touches this row. Returns the tier written, or null.
 */
export async function writeSignupTier(db: D1Database, userId: string, now = new Date().toISOString()): Promise<string | null> {
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(userId)) throw new CreatorTierError(400, 'invalid_user');
	const tierId = (await readDefaultTier(db))?.id ?? DEFAULT_TIER_ID;
	const result = await db
		.prepare(
			`INSERT INTO creator_tier_assignments (user_id, tier_id, source, assigned_by, assigned_at) VALUES (?, ?, 'admin', ?, ?)
			 ON CONFLICT (user_id) DO NOTHING`,
		)
		.bind(userId, tierId, SIGNUP_TIER_ASSIGNER, now)
		.run();
	return (result.meta?.changes ?? 0) > 0 ? tierId : null;
}

/**
 * Makes `tierId` the default tier. A deleted or unknown tier cannot be the
 * default, nor can the retired 'none' (Free is the minimum). Returns the
 * previous default (for the audit and the admin's Undo).
 */
export async function setDefaultTier(
	db: D1Database,
	tierId: string,
	actorId: string,
	now = new Date().toISOString(),
): Promise<{ previous: DefaultTierId; defaultTierId: DefaultTierId }> {
	if (tierId === NO_DEFAULT_TIER) throw new CreatorTierError(400, 'invalid_default', 'The default must be a tier; Free is the minimum');
	if (!(await readTier(db, tierId))) {
		const deleted = await db.prepare('SELECT 1 AS n FROM creator_tiers WHERE id = ? AND deleted_at IS NOT NULL').bind(tierId).first();
		if (deleted) throw new CreatorTierError(409, 'default_tier_deleted', 'A deleted tier cannot be the default; restore it first');
		throw new CreatorTierError(404, 'tier_not_found');
	}
	if ((await readTier(db, tierId))?.hidden) throw new CreatorTierError(409, 'default_tier_hidden', 'A hidden tier cannot be the default; show it first');
	const previous = await readDefaultTierId(db);
	await db
		.prepare(
			`INSERT INTO creator_tier_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
		)
		.bind(DEFAULT_TIER_KEY, tierId, actorId, now)
		.run();
	return { previous, defaultTierId: tierId };
}

/** Who stored a super admin's automatic Unlimited assignment */
export const SUPER_ADMIN_ASSIGNER = 'system:super-admin';

/**
 * Super admins hold a stored Unlimited assignment too (owner, 2026-11-10), so
 * their access shows in the admin. It is a record of the role, not a grant:
 * resolveCreator honours it only while the token carries Super Admin and
 * deletes it once the role is gone, so a revoked super admin keeps nothing.
 * Written once, on first sight; never overwrites a tier an admin set. A failed
 * write is logged, never blocks the request.
 */
async function storeSuperAdminTier(db: D1Database, userId: string): Promise<void> {
	try {
		await db
			.prepare(
				`INSERT INTO creator_tier_assignments (user_id, tier_id, source, assigned_by, assigned_at) VALUES (?, 'unlimited', 'admin', ?, ?)
				 ON CONFLICT (user_id) DO NOTHING`,
			)
			.bind(userId, SUPER_ADMIN_ASSIGNER, new Date().toISOString())
			.run();
	} catch (error) {
		logger.warn('[Creator] Could not store the super admin Unlimited tier', { userId, error: error instanceof Error ? error.message : String(error) });
	}
}

/** Removes an automatic super admin row (the role was revoked); admin-set tiers are untouched. */
async function dropSuperAdminTier(db: D1Database, userId: string): Promise<void> {
	try {
		await db.prepare('DELETE FROM creator_tier_assignments WHERE user_id = ? AND assigned_by = ?').bind(userId, SUPER_ADMIN_ASSIGNER).run();
		logger.info('[Creator] Removed the automatic Unlimited tier of a former super admin', { userId });
	} catch (error) {
		logger.warn('[Creator] Could not remove a former super admin Unlimited tier', { userId, error: error instanceof Error ? error.message : String(error) });
	}
}

/** Roles are known only when the caller passed an array (a token's roles, possibly empty). */
function rolesKnown(roles: readonly string[] | null | undefined): roles is readonly string[] {
	return Array.isArray(roles);
}

/**
 * The tier that applies to `userId` acting (optionally) on a channel owned by
 * `channelOwnerId`. Throws when D1 cannot answer (fail closed).
 */
export async function resolveCreator(
	db: D1Database,
	who: { userId: string; roles?: readonly string[] | null; channelOwnerId?: string | null },
): Promise<ResolvedCreator> {
	const unlimited = { ...DEFAULT_UNLIMITED_TIER, updatedAt: null, updatedBy: null };
	const ownChannel = !who.channelOwnerId || who.channelOwnerId === who.userId;
	if (ownChannel && isSuperAdmin(who.roles)) {
		await storeSuperAdminTier(db, who.userId);
		return { subjectId: who.userId, tier: unlimited, via: 'super_admin' };
	}
	const subjectId = ownChannel ? who.userId : (who.channelOwnerId as string);
	let assignment = await readAssignment(db, subjectId);
	// An automatic super admin row is only as good as the role: it never grants
	// on someone else's channel, and once the role is gone it is removed. Only a
	// caller whose roles are known can show the role is gone: with roles unknown
	// (null or undefined: a server path with no token) the stored row stands.
	if (assignment?.assignedBy === SUPER_ADMIN_ASSIGNER) {
		if (subjectId === who.userId) {
			if (!rolesKnown(who.roles)) return { subjectId, tier: unlimited, via: 'super_admin' };
			if (!isSuperAdmin(who.roles)) await dropSuperAdminTier(db, subjectId);
		}
		assignment = null;
	}
	if (!assignment) {
		// A super admin working on someone else's channel still has their own Unlimited
		if (isSuperAdmin(who.roles)) return { subjectId: who.userId, tier: unlimited, via: 'super_admin' };
		return resolveUnassigned(db, subjectId);
	}
	const tier = await readTier(db, assignment.tierId);
	if (!tier && isSuperAdmin(who.roles)) return { subjectId: who.userId, tier: unlimited, via: 'super_admin' };
	// An assignment to a tier that no longer exists falls back to Free, never to more
	if (!tier) return resolveUnassigned(db, subjectId);
	return { subjectId, tier, via: 'tier', since: assignment.assignedAt };
}

/**
 * The tier of a channel's owner, for what visitors meet on the channel (its live chat). Read only: unlike
 * resolveCreator with the owner as the caller, it never drops a super admin's automatic tier. A super
 * admin's own channel has everything.
 */
export async function channelOwnerTier(db: D1Database, ownerId: string): Promise<CreatorTier | null> {
	const assignment = await readAssignment(db, ownerId);
	if (assignment?.assignedBy === SUPER_ADMIN_ASSIGNER) return { ...DEFAULT_UNLIMITED_TIER, updatedAt: null, updatedBy: null };
	if (assignment) {
		const tier = await readTier(db, assignment.tierId);
		if (tier) return tier;
	}
	return (await resolveUnassigned(db, ownerId)).tier;
}

/**
 * Assigns a user's tier (every account keeps one: there is no "remove"; null
 * is refused). Returns the previous assignment.
 */
export async function assignTier(
	db: D1Database,
	userId: string,
	tierId: string | null,
	actorId: string,
	source: CreatorTierSource = 'admin',
	now = new Date().toISOString(),
): Promise<{ previous: CreatorTierAssignment | null; assignment: CreatorTierAssignment | null }> {
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(userId)) {
		throw new CreatorTierError(400, 'invalid_user');
	}
	if (tierId === null) throw new CreatorTierError(400, 'tier_required', 'Every account has a tier: choose one');
	const previous = await readAssignment(db, userId);
	if (!(await readTier(db, tierId))) throw new CreatorTierError(404, 'tier_not_found');
	const assignment: CreatorTierAssignment = { userId, tierId, source, assignedBy: actorId, assignedAt: now };
	await db
		.prepare(
			`INSERT INTO creator_tier_assignments (user_id, tier_id, source, assigned_by, assigned_at) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (user_id) DO UPDATE SET tier_id = excluded.tier_id, source = excluded.source,
			   assigned_by = excluded.assigned_by, assigned_at = excluded.assigned_at`,
		)
		.bind(userId, tierId, source, actorId, now)
		.run();
	return { previous, assignment };
}

/**
 * Removes an account's tier row: only for an account being erased (a revoked
 * invite's purge). A live account always keeps a tier (assignTier refuses null).
 */
export async function removeTierOfErasedAccount(db: D1Database, userId: string): Promise<CreatorTierAssignment | null> {
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(userId)) return null;
	const previous = await readAssignment(db, userId);
	if (previous) await db.prepare('DELETE FROM creator_tier_assignments WHERE user_id = ?').bind(userId).run();
	return previous;
}

export interface TierInput {
	name?: unknown;
	unlimited?: unknown;
	perHour?: unknown;
	perDay?: unknown;
	maxConcurrent?: unknown;
	maxChannels?: unknown;
	captionMinutesMonth?: unknown;
	importCountsAgainstLimits?: unknown;
	audioTracksPerVideo?: unknown;
	recitationMetadata?: unknown;
	notesMax?: unknown;
	supportReceive?: unknown;
	agentAccess?: unknown;
	channelDesign?: unknown;
	shortsExtractPerMonth?: unknown;
	shortsSuggestHoursPerMonth?: unknown;
	shortsSuggestAutoHoursPerMonth?: unknown;
	maxFileMb?: unknown;
	maxDurationMinutes?: unknown;
	maxBatchFiles?: unknown;
	agentRequestsPerMinute?: unknown;
	agentWritesPerDay?: unknown;
	live?: unknown;
	liveHoursMonth?: unknown;
	liveMaxConcurrent?: unknown;
	liveMaxStreamMinutes?: unknown;
	liveChat?: unknown;
	livePremieres?: unknown;
	liveEvents?: unknown;
	uploads?: unknown;
	channels?: unknown;
	requestable?: unknown;
	hidden?: unknown;
	sortOrder?: unknown;
	nameAr?: unknown;
	description?: unknown;
	descriptionAr?: unknown;
}

function intIn(value: unknown, field: keyof typeof CREATOR_TIER_BOUNDS): number {
	const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
	const { min, max } = CREATOR_TIER_BOUNDS[field];
	if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) {
		throw new CreatorTierError(400, 'invalid_tier', `${field} must be a whole number from ${min} to ${max}`);
	}
	return n;
}

/** An optional text field: undefined keeps `current`, '' or null clears it. */
function optionalText(value: unknown, current: string | null | undefined, field: string, max: number): string | null {
	if (value === undefined) return current ?? null;
	if (value === null) return null;
	if (typeof value !== 'string') throw new CreatorTierError(400, 'invalid_tier', `${field} must be text`);
	const text = value.trim();
	if (text.length > max) throw new CreatorTierError(400, 'invalid_tier', `${field} must be at most ${max} characters`);
	return text || null;
}

function bool(value: unknown, current: boolean | undefined, fallback: boolean): boolean {
	if (value === undefined) return current ?? fallback;
	return value === true;
}

/** Validates a full tier definition (the shipped `unlimited` tier stays unlimited; Free, the minimum, is fully editable). */
export function validateTier(id: string, input: TierInput, current?: CreatorTier | null): Omit<CreatorTier, 'updatedAt' | 'updatedBy'> {
	const name = typeof input.name === 'string' ? input.name.trim() : current?.name ?? '';
	if (!name || name.length > CREATOR_TIER_TEXT.name) throw new CreatorTierError(400, 'invalid_tier', `name must be 1 to ${CREATOR_TIER_TEXT.name} characters`);
	const unlimited = id === DEFAULT_UNLIMITED_TIER.id ? true : input.unlimited === undefined ? current?.unlimited ?? false : input.unlimited === true;
	const text = {
		nameAr: optionalText(input.nameAr, current?.nameAr, 'nameAr', CREATOR_TIER_TEXT.name),
		description: optionalText(input.description, current?.description, 'description', CREATOR_TIER_TEXT.description),
		descriptionAr: optionalText(input.descriptionAr, current?.descriptionAr, 'descriptionAr', CREATOR_TIER_TEXT.description),
	};
	const rawImport = input.importCountsAgainstLimits ?? current?.importCountsAgainstLimits ?? true;
	if (typeof rawImport !== 'boolean') throw new CreatorTierError(400, 'invalid_tier', 'importCountsAgainstLimits must be true or false');
	const importCountsAgainstLimits = rawImport;
	const requestable = bool(input.requestable, current?.requestable, false);
	if (input.hidden !== undefined && typeof input.hidden !== 'boolean') throw new CreatorTierError(400, 'invalid_tier', 'hidden must be true or false');
	const hidden = bool(input.hidden, current?.hidden, false);
	const sortOrder = intIn(input.sortOrder ?? current?.sortOrder ?? 50, 'sortOrder');
	if (input.supportReceive !== undefined && typeof input.supportReceive !== 'boolean') throw new CreatorTierError(400, 'invalid_tier', 'supportReceive must be true or false');
	const supportReceive = bool(input.supportReceive, current?.supportReceive, false);
	// Agents (AUN-AGENTS §6.4): the same for unlimited tiers; empty limits use AGENT_DEFAULT_LIMITS
	if (input.agentAccess !== undefined && typeof input.agentAccess !== 'boolean') throw new CreatorTierError(400, 'invalid_tier', 'agentAccess must be true or false');
	const agentLimit = (field: 'agentRequestsPerMinute' | 'agentWritesPerDay') => {
		const raw = input[field] === undefined ? current?.[field] ?? null : input[field];
		return raw === null || raw === '' ? null : intIn(raw, field);
	};
	if (input.channelDesign !== undefined && typeof input.channelDesign !== 'boolean') throw new CreatorTierError(400, 'invalid_tier', 'channelDesign must be true or false');
	const agent = {
		// Channel design (AUN-CHANNEL-DESIGN CD-D1): kept on unlimited tiers too, where it is implied anyway
		channelDesign: bool(input.channelDesign, current?.channelDesign, false),
		agentAccess: bool(input.agentAccess, current?.agentAccess, false),
		agentRequestsPerMinute: agentLimit('agentRequestsPerMinute'),
		agentWritesPerDay: agentLimit('agentWritesPerDay'),
	};
	if (unlimited) {
		return {
			id, name, ...text, unlimited, uploads: true, channels: true, requestable, hidden, sortOrder, perHour: 0, perDay: 0, maxConcurrent: 0, maxChannels: null, captionMinutesMonth: 0,
			importCountsAgainstLimits, audioTracksPerVideo: 0, recitationMetadata: true, live: true, liveHoursMonth: 0, liveMaxConcurrent: 0, liveMaxStreamMinutes: 0,
			// Shorts allowances are ignored on unlimited tiers (tierAllowsShorts*), like the other counts
			shortsExtractPerMonth: 0, shortsSuggestHoursPerMonth: 0, shortsSuggestAutoHoursPerMonth: 0,
			// Upload shape limits don't apply to unlimited tiers (tierUploadLimits)
			maxFileMb: null, maxDurationMinutes: null, maxBatchFiles: UPLOAD_BATCH_FILES_CEILING,
			notesMax: null, supportReceive, ...agent,
		};
	}
	// A new tier allows uploads and channels unless the admin says otherwise (what a tier meant before the flags)
	const uploads = bool(input.uploads, current?.uploads, true);
	const channels = bool(input.channels, current?.channels, true);
	const pick = (field: 'perHour' | 'perDay' | 'maxConcurrent') => intIn(input[field] ?? current?.[field], field);
	const perHour = pick('perHour');
	const perDay = pick('perDay');
	if (perDay < perHour) throw new CreatorTierError(400, 'invalid_tier', 'perDay must be at least perHour');
	const rawChannels = input.maxChannels === undefined ? current?.maxChannels ?? null : input.maxChannels;
	const maxChannels = rawChannels === null || rawChannels === '' ? null : intIn(rawChannels, 'maxChannels');
	const captionMinutesMonth = intIn(input.captionMinutesMonth ?? current?.captionMinutesMonth ?? 0, 'captionMinutesMonth');
	const audioTracksPerVideo = intIn(input.audioTracksPerVideo ?? current?.audioTracksPerVideo ?? 0, 'audioTracksPerVideo');
	// Shorts from videos and suggested Shorts (migration 0152): monthly allowances, 0 = hidden
	const shorts = {
		shortsExtractPerMonth: intIn(input.shortsExtractPerMonth ?? current?.shortsExtractPerMonth ?? 0, 'shortsExtractPerMonth'),
		shortsSuggestHoursPerMonth: intIn(input.shortsSuggestHoursPerMonth ?? current?.shortsSuggestHoursPerMonth ?? 0, 'shortsSuggestHoursPerMonth'),
		shortsSuggestAutoHoursPerMonth: intIn(input.shortsSuggestAutoHoursPerMonth ?? current?.shortsSuggestAutoHoursPerMonth ?? 0, 'shortsSuggestAutoHoursPerMonth'),
	};
	// Upload shape (#1429): empty = no limit for size and length; the batch defaults to the ceiling
	const optionalLimit = (field: 'maxFileMb' | 'maxDurationMinutes') => {
		const raw = input[field] === undefined ? current?.[field] ?? null : input[field];
		return raw === null || raw === '' ? null : intIn(raw, field);
	};
	const upload = {
		maxFileMb: optionalLimit('maxFileMb'),
		maxDurationMinutes: optionalLimit('maxDurationMinutes'),
		maxBatchFiles: intIn(input.maxBatchFiles ?? current?.maxBatchFiles ?? UPLOAD_BATCH_FILES_CEILING, 'maxBatchFiles'),
	};
	const recitationMetadata = bool(input.recitationMetadata, current?.recitationMetadata, true);
	// Live: a boolean, and its limits are kept (validated) even while live is off, so turning it back on restores them
	if (input.live !== undefined && typeof input.live !== 'boolean') throw new CreatorTierError(400, 'invalid_tier', 'live must be true or false');
	const live: boolean = input.live === undefined ? current?.live ?? false : input.live === true;
	// true, false, or null = follow `live`; left out keeps what is stored
	const liveCapabilities: Partial<Pick<CreatorTier, TierLiveCapability>> = {};
	for (const field of TIER_LIVE_CAPABILITIES) {
		const value = input[field] === undefined ? current?.[field] : input[field];
		if (value === undefined || value === null) continue;
		if (typeof value !== 'boolean') throw new CreatorTierError(400, 'invalid_tier', `${field} must be true, false or null`);
		liveCapabilities[field] = value;
	}
	// A limit left at an unlimited tier's 0 (the tier just stopped being unlimited) starts from the Creator default
	const liveLimit = (field: 'liveHoursMonth' | 'liveMaxConcurrent' | 'liveMaxStreamMinutes') =>
		intIn(input[field] ?? (current?.[field] || DEFAULT_CREATOR_TIER[field]), field);
	const rawNotesMax = input.notesMax === undefined ? (current?.notesMax === undefined ? 1000 : current.notesMax) : input.notesMax;
	const notesMax = rawNotesMax === null || rawNotesMax === '' ? null : intIn(rawNotesMax, 'notesMax');
	return {
		id, name, ...text, unlimited, uploads, channels, requestable, hidden, sortOrder, perHour, perDay, maxConcurrent: pick('maxConcurrent'), maxChannels, captionMinutesMonth, importCountsAgainstLimits, audioTracksPerVideo, recitationMetadata,
		live, liveHoursMonth: liveLimit('liveHoursMonth'), liveMaxConcurrent: liveLimit('liveMaxConcurrent'), liveMaxStreamMinutes: liveLimit('liveMaxStreamMinutes'),
		...liveCapabilities,
		...shorts,
		...upload,
		notesMax, supportReceive, ...agent,
	};
}

/**
 * Ids admins never type (owner rule): a new tier's id comes from its English
 * name ("Gold Plus" -> gold-plus), or a random one when the name has no Latin
 * letters or digits (an Arabic-only name). Never one a route or an audit key
 * uses, unique among every tier ever stored (soft-deleted ones included), and
 * immutable: renaming a tier never changes it.
 */
const RESERVED_TIER_IDS = new Set(['none', 'default', 'order', 'deleted', 'purge', 'audit', 'new']);

export function tierIdBase(name: string): string | null {
	const slug = name
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 32)
		.replace(/-+$/, '');
	return slug.length >= 2 && /^[a-z0-9]/.test(slug) ? slug : null;
}

const randomTierId = () => `tier-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;

export async function newTierId(db: D1Database, name: string): Promise<string> {
	const taken = async (id: string) =>
		RESERVED_TIER_IDS.has(id) || SHIPPED_TIERS.some((t) => t.id === id) || !!(await db.prepare('SELECT 1 AS n FROM creator_tiers WHERE id = ?').bind(id).first());
	const base = tierIdBase(name);
	if (base) {
		for (let n = 1; n <= 20; n++) {
			const id = n === 1 ? base : `${base}-${n}`;
			if (!(await taken(id))) return id;
		}
	}
	for (;;) {
		const id = randomTierId();
		if (!(await taken(id))) return id;
	}
}

/** Add tier: the id is made here from the name (never sent by the admin). */
export async function createTier(db: D1Database, input: TierInput, actorId: string, now = new Date().toISOString(), opts: { requireLocalized?: boolean } = {}): Promise<{ previous: CreatorTier | null; tier: CreatorTier }> {
	const name = typeof input.name === 'string' ? input.name.trim() : '';
	if (!name) throw new CreatorTierError(400, 'invalid_tier', `name must be 1 to ${CREATOR_TIER_TEXT.name} characters`);
	return saveTier(db, await newTierId(db, name), input, actorId, { create: true, requireLocalized: opts.requireLocalized }, now);
}

/** Creates (new id) or replaces a tier definition. */
export async function saveTier(
	db: D1Database,
	id: string,
	input: TierInput,
	actorId: string,
	/** requireLocalized: the admin's create/edit (owner rule: both languages of the name and the description) */
	opts: { create?: boolean; requireLocalized?: boolean } = {},
	now = new Date().toISOString(),
): Promise<{ previous: CreatorTier | null; tier: CreatorTier }> {
	if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(id)) throw new CreatorTierError(400, 'invalid_tier', 'id must be 2 to 40 lowercase letters, digits or dashes');
	const previous = await readTier(db, id);
	if (opts.create && previous) throw new CreatorTierError(409, 'tier_exists');
	// The upsert below must never bring a soft-deleted tier back silently: that is a restore
	if (opts.create && (await db.prepare('SELECT 1 AS n FROM creator_tiers WHERE id = ? AND deleted_at IS NOT NULL').bind(id).first())) {
		throw new CreatorTierError(409, 'tier_deleted', 'A deleted tier with this id is in Recently deleted; restore it or choose another id');
	}
	if (!opts.create && !previous) throw new CreatorTierError(404, 'tier_not_found');
	const tier = { ...validateTier(id, input, previous), updatedAt: now, updatedBy: actorId };
	// The default tier is what every new account gets, so it is never hidden (owner, 2026-11-19)
	if (tier.hidden && !previous?.hidden && (await readDefaultTierId(db)) === id) {
		throw new CreatorTierError(409, 'default_tier_hidden', 'The default tier cannot be hidden; set another default first');
	}
	if (opts.requireLocalized) {
		// Localized fields (owner rule 2026-11-16): the name and the description in English and in Arabic, no fallback
		const missing = (['nameAr', 'description', 'descriptionAr'] as const).filter((f) => !tier[f]?.trim());
		if (missing.length) throw new CreatorTierError(400, 'tier_text_missing', `Enter ${missing.join(', ')}: a tier's name and description are needed in English and in Arabic`);
		// The English name is English (Arabic-only text belongs in nameAr)
		if (/[\u0600-\u06FF]/.test(tier.name) && !/[A-Za-z0-9]/.test(tier.name)) throw new CreatorTierError(400, 'tier_name_not_english', 'The English name must be written with English letters');
	}
	await db
		.prepare(
			`INSERT INTO creator_tiers (id, name, name_ar, description, description_ar, unlimited, uploads, channels, requestable, hidden, sort_order,
			   per_hour, per_day, max_concurrent, max_channels, caption_minutes_month, import_counts_limits, audio_tracks_per_video, recitation_metadata,
			   live, live_hours_month, live_max_concurrent, live_max_stream_minutes, live_chat, live_premieres, live_events,
			   notes_max, support_receive, agent_access, agent_requests_per_minute, agent_writes_per_day, channel_design,
			   shorts_extract_per_month, shorts_suggest_hours_per_month, shorts_suggest_auto_hours_per_month,
			   max_file_mb, max_duration_minutes, max_batch_files, updated_at, updated_by)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET name = excluded.name, name_ar = excluded.name_ar, description = excluded.description,
			   description_ar = excluded.description_ar, unlimited = excluded.unlimited, uploads = excluded.uploads, channels = excluded.channels,
			   requestable = excluded.requestable, hidden = excluded.hidden, sort_order = excluded.sort_order, per_hour = excluded.per_hour,
			   per_day = excluded.per_day, max_concurrent = excluded.max_concurrent, max_channels = excluded.max_channels,
			   caption_minutes_month = excluded.caption_minutes_month, import_counts_limits = excluded.import_counts_limits, audio_tracks_per_video = excluded.audio_tracks_per_video,
			   recitation_metadata = excluded.recitation_metadata, live = excluded.live, live_hours_month = excluded.live_hours_month,
			   live_max_concurrent = excluded.live_max_concurrent, live_max_stream_minutes = excluded.live_max_stream_minutes,
			   live_chat = excluded.live_chat, live_premieres = excluded.live_premieres, live_events = excluded.live_events,
			   notes_max = excluded.notes_max, support_receive = excluded.support_receive,
			   agent_access = excluded.agent_access, agent_requests_per_minute = excluded.agent_requests_per_minute, agent_writes_per_day = excluded.agent_writes_per_day,
			   channel_design = excluded.channel_design,
			   shorts_extract_per_month = excluded.shorts_extract_per_month, shorts_suggest_hours_per_month = excluded.shorts_suggest_hours_per_month,
			   shorts_suggest_auto_hours_per_month = excluded.shorts_suggest_auto_hours_per_month,
			   max_file_mb = excluded.max_file_mb, max_duration_minutes = excluded.max_duration_minutes, max_batch_files = excluded.max_batch_files,
			   updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
		)
		.bind(
			id, tier.name, tier.nameAr, tier.description, tier.descriptionAr, tier.unlimited ? 1 : 0, tier.uploads ? 1 : 0, tier.channels ? 1 : 0,
			tier.requestable ? 1 : 0, tier.hidden ? 1 : 0, tier.sortOrder, tier.perHour, tier.perDay, tier.maxConcurrent, tier.maxChannels, tier.captionMinutesMonth,
			tier.importCountsAgainstLimits ? 1 : 0, tier.audioTracksPerVideo, tier.recitationMetadata ? 1 : 0, tier.live ? 1 : 0, tier.liveHoursMonth, tier.liveMaxConcurrent, tier.liveMaxStreamMinutes,
			...TIER_LIVE_CAPABILITIES.map((field) => (tier[field] === undefined ? null : tier[field] ? 1 : 0)),
			tier.notesMax === undefined ? 1000 : tier.notesMax,
			tier.supportReceive ? 1 : 0,
			tier.agentAccess ? 1 : 0, tier.agentRequestsPerMinute ?? null, tier.agentWritesPerDay ?? null,
			tier.channelDesign ? 1 : 0,
			tier.shortsExtractPerMonth ?? 0, tier.shortsSuggestHoursPerMonth ?? 0, tier.shortsSuggestAutoHoursPerMonth ?? 0,
			tier.maxFileMb ?? null, tier.maxDurationMinutes ?? null, tier.maxBatchFiles ?? UPLOAD_BATCH_FILES_CEILING,
			now, actorId,
		)
		.run();
	// A new tier without a rank of its own goes just below the top tier (Unlimited as shipped), never above it
	if (opts.create && input.sortOrder === undefined) {
		const others = (await readTiers(db)).map((t) => t.id).filter((x) => x !== id);
		const order = [...others.slice(0, -1), id, ...others.slice(-1)];
		await db.batch(order.map((x, i) => db.prepare('UPDATE creator_tiers SET sort_order = ? WHERE id = ? AND deleted_at IS NULL').bind(i * TIER_RANK_STEP, x)));
		return { previous, tier: { ...tier, sortOrder: order.indexOf(id) * TIER_RANK_STEP } };
	}
	return { previous, tier };
}

/**
 * Admin delete of a tier nobody holds (shipped tiers stay): a soft delete. The
 * tier leaves the tier list and cannot be assigned; it can be restored for 30
 * days, then the admin-api cleanup purges it (purgeTiers).
 */
export async function deleteTier(
	db: D1Database,
	id: string,
	by: { actorId: string; reason?: string | null } = { actorId: 'unknown' },
	now = new Date().toISOString(),
): Promise<{ previous: CreatorTier }> {
	if (SHIPPED_TIERS.some((t) => t.id === id)) throw new CreatorTierError(409, 'tier_shipped', 'The Free, Creator and Unlimited tiers cannot be deleted');
	const previous = await readTier(db, id);
	if (!previous) throw new CreatorTierError(404, 'tier_not_found');
	// New sign-ups get the default: pick another default first
	if ((await readDefaultTierId(db)) === id) throw new CreatorTierError(409, 'tier_is_default', 'This tier is the default; set another default first');
	// Indexed count (idx_creator_tier_assignments_tier), never a scan
	const users = await countTierUsers(db, id);
	if (users > 0) throw new CreatorTierError(409, 'tier_in_use', `${users} users are on this tier; move them first`, { users });
	await db
		.prepare(
			`UPDATE creator_tiers SET deleted_at = ?, deleted_by = ?, delete_reason = ?, purge_requested_at = NULL, purge_requested_by = NULL
			 WHERE id = ? AND deleted_at IS NULL`,
		)
		.bind(now, by.actorId, by.reason ?? null, id)
		.run();
	return { previous };
}

/** A soft-deleted tier as the admin's Recently deleted view lists it. */
export interface DeletedTier {
	id: string;
	name: string;
	deletedAt: string;
	deletedBy: string | null;
	reason: string | null;
	purgeRequestedAt: string | null;
	purgeRequestedBy: string | null;
}

interface DeletedTierRow {
	id: string;
	name: string;
	deleted_at: string;
	deleted_by: string | null;
	delete_reason: string | null;
	purge_requested_at: string | null;
	purge_requested_by: string | null;
}

export async function readDeletedTiers(db: D1Database, limit = 100): Promise<DeletedTier[]> {
	const { results } = await db
		.prepare(
			`SELECT id, name, deleted_at, deleted_by, delete_reason, purge_requested_at, purge_requested_by
			 FROM creator_tiers WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id LIMIT ?`,
		)
		.bind(limit)
		.all<DeletedTierRow>();
	return (results ?? []).map((r) => ({
		id: r.id,
		name: r.name,
		deletedAt: r.deleted_at,
		deletedBy: r.deleted_by,
		reason: r.delete_reason,
		purgeRequestedAt: r.purge_requested_at,
		purgeRequestedBy: r.purge_requested_by,
	}));
}

/** Brings a soft-deleted tier back (also when queued for permanent deletion). */
export async function restoreTier(db: D1Database, id: string): Promise<{ tier: CreatorTier }> {
	const result = await db
		.prepare(
			`UPDATE creator_tiers SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL, purge_requested_at = NULL, purge_requested_by = NULL
			 WHERE id = ? AND deleted_at IS NOT NULL`,
		)
		.bind(id)
		.run();
	if (!((result.meta?.changes ?? 0) > 0)) throw new CreatorTierError(404, 'tier_not_deleted', 'No deleted tier with this id');
	const tier = await readTier(db, id);
	if (!tier) throw new CreatorTierError(404, 'tier_not_found');
	return { tier };
}

/** "Delete permanently now": queues a soft-deleted tier for the next cleanup (nothing is deleted here). */
export async function requestTierPurge(db: D1Database, id: string, actorId: string, now = new Date().toISOString()): Promise<{ id: string; purgeRequestedAt: string }> {
	const result = await db
		.prepare(
			`UPDATE creator_tiers SET purge_requested_at = COALESCE(purge_requested_at, ?), purge_requested_by = COALESCE(purge_requested_by, ?)
			 WHERE id = ? AND deleted_at IS NOT NULL`,
		)
		.bind(now, actorId, id)
		.run();
	if (!((result.meta?.changes ?? 0) > 0)) throw new CreatorTierError(404, 'tier_not_deleted', 'No deleted tier with this id');
	const row = await db.prepare('SELECT purge_requested_at FROM creator_tiers WHERE id = ?').bind(id).first<{ purge_requested_at: string }>();
	return { id, purgeRequestedAt: row?.purge_requested_at ?? now };
}

/**
 * The cleanup's purge (called by the admin-api cleanup), the only code that
 * deletes a tier row: up to `limit` soft-deleted tiers deleted at or before
 * `cutoff` or queued for permanent deletion. A tier that somebody holds is
 * never removed (reported as failed). Each DELETE re-checks its condition, so
 * a restore that lands first wins.
 */
/**
 * Reorders the tiers (the Tiers list's drag or move up/down): `ids` must be
 * every live tier, lowest rank first; ranks become 0, 10, 20, … in one batch.
 * Returns the previous order (for the audit and Undo).
 */
export async function reorderTiers(db: D1Database, ids: readonly string[], actorId: string, now = new Date().toISOString()): Promise<{ previous: string[]; order: string[] }> {
	const tiers = await readTiers(db);
	const previous = tiers.map((t) => t.id);
	const unique = new Set(ids);
	if (unique.size !== ids.length || ids.length !== previous.length || !previous.every((id) => unique.has(id))) {
		throw new CreatorTierError(400, 'invalid_order', 'List every tier exactly once', { tiers: previous });
	}
	// A shipped tier without a row yet (D1 fallback) gets its row first, so its rank can be stored
	for (const id of ids) {
		if (!(await db.prepare('SELECT 1 AS n FROM creator_tiers WHERE id = ?').bind(id).first())) await saveTier(db, id, {}, actorId, {}, now);
	}
	await db.batch(
		// Only the rank: who reordered is in the audit (creator-tier:order), not on each tier's edit stamp
		ids.map((id, i) => db.prepare('UPDATE creator_tiers SET sort_order = ? WHERE id = ? AND deleted_at IS NULL').bind(i * TIER_RANK_STEP, id)),
	);
	return { previous, order: [...ids] };
}

/** Users on a tier: one indexed count (idx_creator_tier_assignments_tier). */
export async function countTierUsers(db: D1Database, id: string): Promise<number> {
	const row = await db.prepare('SELECT COUNT(*) AS n FROM creator_tier_assignments WHERE tier_id = ?').bind(id).first<{ n: number }>();
	return Number(row?.n) || 0;
}

/**
 * Permanently deletes soft-deleted tiers past the cutoff (or queued). Checks
 * again at purge time: never a shipped tier, the default, a tier users are on,
 * or one in `keep` (admin-api: tiers that pending invites carry).
 */
export async function purgeTiers(db: D1Database, due: PurgeDue, limit = 100, keep: readonly string[] = []): Promise<{ purged: string[]; failed: { id: string; error: string }[] }> {
	const at = dueClause('deleted_at', due);
	const { results } = await db
		.prepare(
			`SELECT id FROM creator_tiers WHERE deleted_at IS NOT NULL AND (${at.sql} OR purge_requested_at IS NOT NULL)
			 ORDER BY deleted_at LIMIT ?`,
		)
		.bind(...at.binds, limit)
		.all<{ id: string }>();
	const purged: string[] = [];
	const failed: { id: string; error: string }[] = [];
	for (const { id } of results ?? []) {
		if (SHIPPED_TIERS.some((t) => t.id === id)) {
			failed.push({ id, error: 'shipped tier' });
			continue;
		}
		if (keep.includes(id)) {
			failed.push({ id, error: 'pending invites carry it' });
			continue;
		}
		if ((await readDefaultTierId(db)) === id) {
			failed.push({ id, error: 'the default tier' });
			continue;
		}
		const result = await db
			.prepare(
				`DELETE FROM creator_tiers WHERE id = ? AND deleted_at IS NOT NULL AND (${at.sql} OR purge_requested_at IS NOT NULL)
				 AND NOT EXISTS (SELECT 1 FROM creator_tier_assignments WHERE tier_id = ?)`,
			)
			.bind(id, ...at.binds, id)
			.run();
		if ((result.meta?.changes ?? 0) > 0) purged.push(id);
		else failed.push({ id, error: 'held by users or restored' });
	}
	return { purged, failed };
}

/**
 * Channel creation within a tier's limit, safe against parallel requests and
 * against the ownership index (content_ownership, written from the queue)
 * lagging behind: a create first reserves a slot in upload_rate_leases with
 * one conditional INSERT (D1 runs it alone, so N parallel creates take at most
 * the free slots). A reservation counts until its channel is in the index;
 * the create's answer turns it into the channel's id, a failed create drops it.
 */
const CHANNEL_RESERVATION = 'channel_create';
/** A failed or never-indexed create stops counting after this */
const RESERVATION_TTL_SECONDS = 24 * 60 * 60;
/**
 * A reservation (alias `l`) still stands for a channel in flight: its channel is
 * neither in the index nor deleted. Deleting a channel removes its index row and
 * leaves a tombstone (syncOwnership); without the tombstone check the settled
 * reservation counted again for the rest of its 24 h, so a deleted channel kept
 * its slot (QA E2E, 2026-11-12: "You can own up to 3 channels" with one left).
 */
const RESERVATION_PENDING = `NOT EXISTS (SELECT 1 FROM content_ownership c WHERE c.kind = 'channel' AND c.id = l.lease_id)
			      AND NOT EXISTS (SELECT 1 FROM search_tombstones t WHERE t.entity = '${ownershipTombstone('channel')}' AND t.id = l.lease_id)`;

/** Channels the user owns plus creates in flight or not indexed yet. */
/**
 * Channels the user owns plus channel creates still in flight (a reservation whose channel is
 * not indexed yet). The in-flight check is a correlated NOT EXISTS on the primary key: the
 * earlier `lease_id NOT IN (SELECT id … WHERE kind = 'channel')` built the list of every
 * channel on each call (~6k rows read per call on QA, 63k calls a day, 2026-11-11), which
 * helped exhaust the search database ("D1 DB is overloaded").
 */
export async function countChannelSlots(db: D1Database, userId: string, nowMs = Date.now()): Promise<number> {
	const row = await db
		.prepare(
			`SELECT
			   (SELECT COUNT(*) FROM content_ownership WHERE kind = 'channel' AND owner_id = ?1 AND is_deleted = 0)
			 + (SELECT COUNT(*) FROM upload_rate_leases l WHERE l.user_id = ?1 AND l.operation = ?2 AND l.expires_at > ?3
			      AND ${RESERVATION_PENDING}) AS n`,
		)
		.bind(userId, CHANNEL_RESERVATION, Math.floor(nowMs / 1000))
		.first<{ n: number }>();
	return Number(row?.n) || 0;
}

/** Reserves a channel slot when fewer than `max` are taken. Returns the reservation id, or null when full. */
export async function reserveChannelSlot(db: D1Database, userId: string, max: number, nowMs = Date.now()): Promise<string | null> {
	const id = `pending:${crypto.randomUUID()}`;
	const now = Math.floor(nowMs / 1000);
	const result = await db
		.prepare(
			`INSERT INTO upload_rate_leases (user_id, operation, lease_id, expires_at)
			 SELECT ?1, ?2, ?3, ?4
			 WHERE (SELECT COUNT(*) FROM content_ownership WHERE kind = 'channel' AND owner_id = ?1 AND is_deleted = 0)
			     + (SELECT COUNT(*) FROM upload_rate_leases l WHERE l.user_id = ?1 AND l.operation = ?2 AND l.expires_at > ?5
			          AND ${RESERVATION_PENDING}) < ?6`,
		)
		.bind(userId, CHANNEL_RESERVATION, id, now + RESERVATION_TTL_SECONDS, now, max)
		.run();
	return (result.meta?.changes ?? 0) > 0 ? id : null;
}

/** The create finished: the reservation becomes the channel's id (it stops counting once indexed), or is dropped. */
export async function settleChannelSlot(db: D1Database, userId: string, reservation: string, channelId: string | null): Promise<void> {
	const stmt = channelId
		? db.prepare('UPDATE upload_rate_leases SET lease_id = ? WHERE user_id = ? AND operation = ? AND lease_id = ?').bind(channelId, userId, CHANNEL_RESERVATION, reservation)
		: db.prepare('DELETE FROM upload_rate_leases WHERE user_id = ? AND operation = ? AND lease_id = ?').bind(userId, CHANNEL_RESERVATION, reservation);
	await stmt.run();
}

/** Records an upload-limit refusal (the admin's notice to raise a limit). Never throws. */
export async function recordLimitHit(db: D1Database, userId: string, period: string, tierId: string | null, nowMs = Date.now()): Promise<void> {
	try {
		await db
			.prepare('INSERT INTO upload_limit_hits (id, user_id, period, tier_id, hit_at) VALUES (?, ?, ?, ?, ?)')
			.bind(crypto.randomUUID(), userId, period, tierId, Math.floor(nowMs / 1000))
			.run();
	} catch {
		// The refusal itself is already logged as a warning by the caller
	}
}

export async function pruneLimitHits(db: D1Database, nowMs = Date.now()): Promise<void> {
	await db.prepare('DELETE FROM upload_limit_hits WHERE hit_at < ?').bind(Math.floor(nowMs / 1000) - 30 * 86400).run();
}
