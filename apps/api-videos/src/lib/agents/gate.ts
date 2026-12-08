/**
 * The agent gate (wiki AUN-AGENTS §4.3, §6.4): every request an agent makes passes it, in this
 * order, before the endpoint runs.
 *
 *   1. the agentAccess switch                       404 feature_off (unreadable reads as off)
 *   2. the route is open to agents, and the token   403 insufficient_scope
 *      was granted its scope (scopes.ts)
 *   3. the app is not blocked (deny: keys in KV)    403 agent_client_blocked (unreadable: 503)
 *   4. the caller may use agents (access.ts)        403 agent_access_denied (unreadable: 503)
 *   5. the caller's limits: edge ceilings (reads,   429 rate_limited (Retry-After) /
 *      writes), then their tier's requests per      429 agent_quota_daily ({limit})
 *      minute and writes per day (D1 agent_usage); X-RateLimit-* report the minute window
 *
 * Callers: agent tokens (aud = this API's resource, middleware/auth.ts) and Studio's own sign-in
 * marking an assistant's call with X-AUN-Agent (AGT-D17, wiki AUN-AGENTS-LOCAL §4.3,
 * lib/agents/studio.ts). Studio passes `scopes: 'all'` and no denylist check (its client is ours);
 * routes closed to agents stay closed to it. A Studio caller the agent settings don't allow gets
 * 404 feature_off, as when the switch is off: Studio then won't open agent sessions.
 */
import type { Context } from 'hono';
import { currentRequestOrigin, noteOrigin } from '@al-ummah/shared-types/error-trail';
import { isAgentClientDenied, readFeatureSwitches, type AgentCallerAccess, type DenylistReader, type SwitchesEnv } from '@al-ummah/shared-types';
import { apiError } from '../api-error';
import { featureOff } from '../features/off';
import { logger } from '../logger';
import { resolveAgentCallerAccess } from './access';
import { agentScopeFor, isAgentWrite, unversionedPath } from './scopes';

export interface AgentCaller {
	userId: string;
	/** Token roles; null when unknown */
	roles: readonly string[] | null;
	clientId: string;
	clientName?: string;
	/** Granted scopes, or 'all' for Studio's own sign-in (routes closed to agents stay closed) */
	scopes: readonly string[] | 'all';
	via: 'token' | 'studio';
	/** The assistant Studio's marker names (via 'studio' only; reported, not provable) */
	agentName?: string;
}

/** What a gated request carries (c.get('agent')): for audit rows and the endpoints. */
export interface AgentContext {
	clientId: string;
	clientName?: string;
	scope: string;
	/** Everything the token was granted ('all' for Studio's own sign-in) */
	scopes: AgentCaller['scopes'];
	via: AgentCaller['via'];
	/** The assistant Studio's marker names (via 'studio') */
	agentName?: string;
	access: AgentCallerAccess;
}

export interface AgentGateEnv extends Partial<SwitchesEnv> {
	SEARCH_DB?: D1Database;
	TOKEN_REVOCATIONS?: DenylistReader;
	/** Per-user ceilings at the edge, before any D1 work (generous; the tier limits are below them) */
	AGENT_READ_LIMITER?: RateLimit;
	AGENT_WRITE_LIMITER?: RateLimit;
}

const MINUTE = 60_000;
const DAY = 86_400_000;
/** How long the per-app daily counts are kept (Operations -> Agents) */
export const CLIENT_USAGE_DAYS = 30;

/** The day number of `c:<day>:<client>` buckets: zero-padded, so buckets sort by day. */
const dayLabel = (day: number) => String(day).padStart(6, '0');

/**
 * The usage buckets of a moment (UTC): `m:<epoch minute>` (requests), `d:<epoch day>` (writes)
 * and `c:<epoch day>:<client id>` (requests per app).
 */
export function usageBuckets(now: number, clientId = '') {
	const minute = Math.floor(now / MINUTE);
	const day = Math.floor(now / DAY);
	const reset = (minute + 1) * MINUTE;
	return {
		minute: { bucket: `m:${minute}`, expiresAt: (minute + 2) * MINUTE, reset: Math.floor(reset / 1000), retryAfter: Math.max(1, Math.ceil((reset - now) / 1000)) },
		day: { bucket: `d:${day}`, expiresAt: (day + 2) * DAY },
		client: { bucket: `c:${dayLabel(day)}:${clientId}`, expiresAt: (day + CLIENT_USAGE_DAYS + 1) * DAY },
	};
}

/** The bucket range of the per-app counts from `fromDay` up to and including `toDay`. */
export function clientBucketRange(fromDay: number, toDay: number): { from: string; to: string } {
	return { from: `c:${dayLabel(fromDay)}:`, to: `c:${dayLabel(toDay + 1)}:` };
}

const TAKE = `INSERT INTO agent_usage (user_id, bucket, count, expires_at) VALUES (?1, ?2, 1, ?3)
	ON CONFLICT (user_id, bucket) DO UPDATE SET count = count + 1 WHERE agent_usage.count < ?4
	RETURNING count`;

/**
 * Counts one use in a bucket unless it is already at `limit`. The new count, or null when the
 * limit was reached (the bucket is then left as it is).
 */
export async function takeUsage(db: D1Database, userId: string, bucket: string, limit: number, expiresAt: number): Promise<number | null> {
	const row = await db.prepare(TAKE).bind(userId, bucket, expiresAt, limit).first<{ count: number }>();
	return row ? row.count : null;
}

/**
 * One request against the minute window, counted with the app's daily count in one round trip.
 * The minute count, or null when the caller is at their per-minute limit.
 */
async function takeRequest(db: D1Database, userId: string, buckets: ReturnType<typeof usageBuckets>, perMinute: number): Promise<number | null> {
	const [minute] = await db.batch<{ count: number }>([
		db.prepare(TAKE).bind(userId, buckets.minute.bucket, buckets.minute.expiresAt, perMinute),
		db.prepare(TAKE).bind(userId, buckets.client.bucket, buckets.client.expiresAt, Number.MAX_SAFE_INTEGER),
	]);
	const row = minute?.results?.[0];
	return row ? row.count : null;
}

/** Deletes expired usage rows (cron), a batch at a time through the expires_at index (the table has no rowid). */
export async function sweepAgentUsage(db: D1Database, now = Date.now(), batch = 500): Promise<number> {
	const result = await db
		.prepare('DELETE FROM agent_usage WHERE (user_id, bucket) IN (SELECT user_id, bucket FROM agent_usage WHERE expires_at < ?1 LIMIT ?2)')
		.bind(now, batch)
		.run();
	return result.meta?.changes ?? 0;
}

async function switchOn(env: AgentGateEnv): Promise<boolean> {
	if (!env.SEARCH_DB) return false;
	try {
		const { effective } = await readFeatureSwitches(env as SwitchesEnv);
		return effective.agentAccess === true;
	} catch (error) {
		logger.error('[Agents] Feature switches unreadable', { error: error instanceof Error ? error.message : String(error) });
		return false;
	}
}

const unavailable = (c: Context) => apiError(c, 503, 'service_unavailable', undefined, { 'Retry-After': '5', 'Cache-Control': 'no-store' });

/**
 * Runs the gate for one request. Returns the refusal to send, or null after setting
 * c.get('agent') and the request origin's client.
 */
export async function gateAgentCall(c: Context, caller: AgentCaller, now = Date.now()): Promise<Response | null> {
	const env = (c.env ?? {}) as AgentGateEnv;
	const method = c.req.method;
	const path = unversionedPath(c.req.path);

	if (!(await switchOn(env))) return featureOff(c, 'agentAccess');

	const scope = agentScopeFor(method, path);
	if (!scope || (caller.scopes !== 'all' && !caller.scopes.includes(scope))) {
		const header = scope ? `Bearer error="insufficient_scope", scope="${scope}"` : 'Bearer error="insufficient_scope"';
		return apiError(c, 403, 'insufficient_scope', scope ? { scope } : undefined, { 'WWW-Authenticate': header, 'Cache-Control': 'no-store' });
	}

	if (caller.via === 'token') {
		try {
			if (await isAgentClientDenied(env.TOKEN_REVOCATIONS, caller.clientId)) {
				return apiError(c, 403, 'agent_client_blocked', undefined, { 'Cache-Control': 'no-store' });
			}
		} catch (error) {
			logger.error('[Agents] Denylist unreadable', { error: error instanceof Error ? error.message : String(error) });
			return unavailable(c);
		}
	}

	if (!env.SEARCH_DB) return unavailable(c);
	let access: AgentCallerAccess;
	try {
		access = await resolveAgentCallerAccess(env.SEARCH_DB, caller.userId, caller.roles);
	} catch (error) {
		logger.error('[Agents] Access unreadable', { error: error instanceof Error ? error.message : String(error) });
		return unavailable(c);
	}
	if (!access.allowed) {
		return caller.via === 'studio' ? featureOff(c, 'agentAccess') : apiError(c, 403, 'agent_access_denied', undefined, { 'Cache-Control': 'no-store' });
	}

	const write = isAgentWrite(method);
	const buckets = usageBuckets(now, caller.clientId);
	const windowHeaders = (remaining: number) => ({
		'X-RateLimit-Limit': String(access.requestsPerMinute),
		'X-RateLimit-Remaining': String(Math.max(0, remaining)),
		'X-RateLimit-Reset': String(buckets.minute.reset),
	});
	const tooMany = () =>
		apiError(c, 429, 'rate_limited', { retryAfter: buckets.minute.retryAfter }, { ...windowHeaders(0), 'Retry-After': String(buckets.minute.retryAfter), 'Cache-Control': 'no-store' });
	const limiter = write ? env.AGENT_WRITE_LIMITER : env.AGENT_READ_LIMITER;
	if (limiter) {
		try {
			if (!(await limiter.limit({ key: `agent:${caller.userId}` })).success) return tooMany();
		} catch (error) {
			logger.error('[Agents] Edge limiter failed', { write, error: error instanceof Error ? error.message : String(error) });
		}
	}
	try {
		const used = await takeRequest(env.SEARCH_DB, caller.userId, buckets, access.requestsPerMinute);
		if (used === null) return tooMany();
		if (write && (await takeUsage(env.SEARCH_DB, caller.userId, buckets.day.bucket, access.writesPerDay, buckets.day.expiresAt)) === null) {
			return apiError(c, 429, 'agent_quota_daily', { limit: access.writesPerDay }, { 'Cache-Control': 'no-store' });
		}
		for (const [name, value] of Object.entries(windowHeaders(access.requestsPerMinute - used))) c.header(name, value);
	} catch (error) {
		// Counting is best effort (like the edge limiters): the ceiling above still holds
		logger.error('[Agents] Usage counters failed', { error: error instanceof Error ? error.message : String(error) });
	}

	const reported = caller.via === 'studio' && caller.agentName ? { agentName: caller.agentName } : {};
	const agent: AgentContext = { clientId: caller.clientId, ...(caller.clientName ? { clientName: caller.clientName } : {}), scope, scopes: caller.scopes, via: caller.via, ...reported, access };
	c.set('agent', agent);
	const origin = currentRequestOrigin();
	if (origin) {
		noteOrigin({
			...origin,
			// Studio's call stays the desktop surface it said it was (X-AUN-Client)
			...(caller.via === 'token' ? { surface: 'api' as const } : {}),
			clientId: caller.clientId,
			...(caller.clientName ? { clientName: caller.clientName } : {}),
			...(reported.agentName ? { agentName: reported.agentName, agentReported: true } : {}),
		});
	}
	return null;
}

/** The agent behind the request, when it went through the gate. */
export function agentOf(c: Context): AgentContext | undefined {
	return c.get('agent') as AgentContext | undefined;
}

/**
 * A step inside an endpoint that needs more than the route's scope (wiki AUN-AGENTS §4.3: making
 * an existing video public needs videos:publish, even through PUT /api/videos/:id or a bulk edit).
 * The 403 insufficient_scope refusal when the agent lacks it; null for people and for agents that
 * have it.
 */
export function agentScopeRefusal(c: Context, scope: string): Response | null {
	const agent = agentOf(c);
	if (!agent || agent.scopes === 'all' || agent.scopes.includes(scope)) return null;
	return apiError(c, 403, 'insufficient_scope', { scope }, { 'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${scope}"`, 'Cache-Control': 'no-store' });
}

/** Listed for everyone (`public`), as opposed to unlisted, private or a draft (lib/visibility.ts). */
export function isListedPublic(video: { isDraft?: boolean; isPublic?: boolean; isUnlisted?: boolean }): boolean {
	return video.isDraft !== true && video.isPublic !== false && video.isUnlisted !== true;
}

/** Whether visibility input asks for `public` (visibility wins over isPublic/isUnlisted). */
export function asksForPublic(input: { visibility?: string; isPublic?: boolean; isUnlisted?: boolean }): boolean {
	if (input.visibility !== undefined) return input.visibility === 'public';
	return input.isPublic === true && input.isUnlisted !== true;
}
