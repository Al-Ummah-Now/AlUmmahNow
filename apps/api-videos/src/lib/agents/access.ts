/**
 * Who may use agents (wiki AUN-AGENTS §6.4): the CALLER, never the channel owner. resolveCreator
 * answers with the owner's tier on team channels and short-circuits super admins, which is right
 * for media limits (uploads, live, captions) but not for "may this person connect an assistant".
 *
 *   1. an admin's override for the user (creator_agent_overrides): deny always wins, allow grants;
 *   2. a super admin (token roles) is allowed;
 *   3. otherwise the caller's own tier (assignment, else the default tier) decides.
 *
 * Limits come from the caller's tier, else AGENT_DEFAULT_LIMITS. Media limits keep resolving
 * through resolveCreator against the channel owner.
 */
import {
	AGENT_DEFAULT_LIMITS,
	isSuperAdmin,
	type AgentCallerAccess,
	type CreatorAgentOverride,
	type CreatorTier,
} from '@al-ummah/shared-types';
import { resolveCreator } from '../creatorTiers';

interface OverrideRow {
	user_id: string;
	override: 'allow' | 'deny';
	reason: string | null;
	updated_by: string;
	updated_at: string;
}

const toOverride = (row: OverrideRow): CreatorAgentOverride => ({
	userId: row.user_id,
	override: row.override,
	reason: row.reason,
	updatedBy: row.updated_by,
	updatedAt: row.updated_at,
});

export async function readAgentOverride(db: D1Database, userId: string): Promise<CreatorAgentOverride | null> {
	const row = await db
		.prepare('SELECT user_id, override, reason, updated_by, updated_at FROM creator_agent_overrides WHERE user_id = ?')
		.bind(userId)
		.first<OverrideRow>();
	return row ? toOverride(row) : null;
}

/** Sets (allow/deny) or clears (null) a user's override. Returns the previous one, for the audit and Undo. */
export async function setAgentOverride(
	db: D1Database,
	userId: string,
	override: 'allow' | 'deny' | null,
	actorId: string,
	reason: string | null = null,
	now = new Date().toISOString(),
): Promise<{ previous: CreatorAgentOverride | null; override: CreatorAgentOverride | null }> {
	const previous = await readAgentOverride(db, userId);
	if (override === null) {
		await db.prepare('DELETE FROM creator_agent_overrides WHERE user_id = ?').bind(userId).run();
		return { previous, override: null };
	}
	const text = reason?.trim().slice(0, 500) || null;
	await db
		.prepare(
			`INSERT INTO creator_agent_overrides (user_id, override, reason, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (user_id) DO UPDATE SET override = excluded.override, reason = excluded.reason, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
		)
		.bind(userId, override, text, actorId, now)
		.run();
	return { previous, override: { userId, override, reason: text, updatedBy: actorId, updatedAt: now } };
}

function limitsOf(tier: Pick<CreatorTier, 'agentRequestsPerMinute' | 'agentWritesPerDay'> | null | undefined) {
	return {
		requestsPerMinute: tier?.agentRequestsPerMinute ?? AGENT_DEFAULT_LIMITS.requestsPerMinute,
		writesPerDay: tier?.agentWritesPerDay ?? AGENT_DEFAULT_LIMITS.writesPerDay,
	};
}

/**
 * Whether the caller may use agents, and their agent limits. Throws when D1 cannot answer
 * (callers fail closed). `roles` null = unknown (an admin looking at a user): a super admin's
 * stored automatic tier then stands, and is never dropped by the lookup.
 */
export async function resolveAgentCallerAccess(
	db: D1Database,
	userId: string,
	roles: readonly string[] | null | undefined,
): Promise<AgentCallerAccess> {
	const [override, resolved] = await Promise.all([readAgentOverride(db, userId), resolveCreator(db, { userId, roles })]);
	// A super admin's automatic Unlimited carries no agent limits of its own: the defaults apply
	const tier = resolved.via === 'super_admin' ? null : resolved.tier;
	const limits = limitsOf(tier);
	if (override?.override === 'deny') return { allowed: false, via: 'override_deny', ...limits };
	if (override?.override === 'allow') return { allowed: true, via: 'override_allow', ...limits };
	if (resolved.via === 'super_admin' || isSuperAdmin(roles ?? [])) return { allowed: true, via: 'super_admin', ...limits };
	if (tier?.agentAccess) return { allowed: true, via: 'tier', ...limits };
	return { allowed: false, via: 'none', ...limits };
}

/**
 * An erased account's agent rows (lib/privacy/user-data.ts): the admin's override and the usage
 * counters. Indexed by user (both primary keys start with user_id).
 */
export async function eraseAgentData(db: D1Database, userId: string): Promise<number> {
	const [overrides, usage] = await db.batch([
		db.prepare('DELETE FROM creator_agent_overrides WHERE user_id = ?').bind(userId),
		db.prepare('DELETE FROM agent_usage WHERE user_id = ?').bind(userId),
	]);
	return Number(overrides?.meta?.changes ?? 0) + Number(usage?.meta?.changes ?? 0);
}
