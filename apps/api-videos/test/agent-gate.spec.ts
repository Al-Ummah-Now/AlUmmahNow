/**
 * AUN-AGENTS §4.2–§4.3, §6.4: agent tokens (resource audience, claims), the scope map and the
 * gate every agent request passes (switch, scope, block list, caller access, limits).
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, MemoryQueue } from './helpers';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { setAgentOverride } from '../src/lib/agents/access';
import { gateAgentCall, sweepAgentUsage, usageBuckets, type AgentCaller } from '../src/lib/agents/gate';
import { agentUsageByClient } from '../src/lib/agents/usage';
import { agentClaimsOf, agentResourceFor } from '../src/lib/agents/token';
import { AGENT_SCOPE_ROUTES, agentScopeFor, isAgentWrite } from '../src/lib/agents/scopes';
import { forgetFeatureCaches } from '../src/lib/features';
import { checkAudience, denyClientKey, denyDomainKey, forgetFeatureSwitches, isAgentClientDenied, writeFeatureSwitch } from '@al-ummah/shared-types';
import { authHostsOf, brandOf } from '@al-ummah/tenancy';

const NOW = Date.UTC(2026, 11, 3, 12, 0, 30);
const CIMD = 'https://claude.ai/oauth/mcp-client.json';

beforeEach(() => {
	forgetFeatureCaches();
	forgetFeatureSwitches();
});
afterEach(() => {
	forgetFeatureCaches();
	forgetFeatureSwitches();
});

function jwt(claims: Record<string, unknown>): string {
	const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
	return `${enc({ alg: 'ES256' })}.${enc(claims)}.sig`;
}

class MemoryKv {
	data = new Map<string, string>();
	failing = false;
	async get(key: string, options?: unknown) {
		if (this.failing) throw new Error('kv down');
		const v = this.data.get(key);
		if (v === undefined) return null;
		return (options as { type?: string } | undefined)?.type === 'json' ? JSON.parse(v) : v;
	}
	async put(key: string, value: string) {
		this.data.set(key, value);
	}
}

class Limiter {
	constructor(public allow = true) {}
	keys: string[] = [];
	async limit({ key }: { key: string }) {
		this.keys.push(key);
		return { success: this.allow };
	}
}

async function setup(options: { switchOn?: boolean } = {}) {
	const d1 = new SqliteD1();
	const db = d1 as unknown as D1Database;
	await saveTier(db, 'agents-tier', { name: 'Agents', perHour: 5, perDay: 10, maxConcurrent: 2, agentAccess: true, agentRequestsPerMinute: 3, agentWritesPerDay: 2 }, 'admin-1', { create: true });
	await saveTier(db, 'plain-tier', { name: 'Plain', perHour: 5, perDay: 10, maxConcurrent: 2 }, 'admin-1', { create: true });
	await assignTier(db, 'u_agent', 'agents-tier', 'admin-1');
	await assignTier(db, 'u_plain', 'plain-tier', 'admin-1');
	const kv = new MemoryKv();
	const read = new Limiter();
	const write = new Limiter();
	const env = { SEARCH_DB: db, TOKEN_REVOCATIONS: kv, AGENT_READ_LIMITER: read, AGENT_WRITE_LIMITER: write, global_settings: new MemoryBucket(), queue: new MemoryQueue(), ENVIRONMENT: 'test' };
	if (options.switchOn !== false) {
		await writeFeatureSwitch(env as never, { key: 'agentAccess', enabled: true, expectedVersion: 0, actorId: 'admin-1', currentStored: false });
		forgetFeatureSwitches();
	}
	return { d1, db, kv, read, write, env };
}

const caller = (over: Partial<AgentCaller> = {}): AgentCaller => ({
	userId: 'u_agent',
	roles: [],
	clientId: CIMD,
	scopes: ['videos:read', 'videos:write'],
	via: 'token',
	...over,
});

function appFor(c: AgentCaller, now = NOW) {
	const app = new Hono();
	app.use('*', async (ctx, next) => (await gateAgentCall(ctx, c, now)) ?? next());
	app.all('*', (ctx) => ctx.json({ success: true, agent: ctx.get('agent') ?? null }));
	return app;
}

const call = (app: Hono, env: unknown, method: string, path: string) => app.request(path, { method }, env as never);

describe('agent tokens', () => {
	it('derives the videos API resource from the issuer like Auth does', () => {
		assert.equal(agentResourceFor({ Issuer: 'https://auth.alummahnow.net' }), 'https://videos.api.alummahnow.net');
		assert.equal(agentResourceFor({ Issuer: 'https://auth.qa.alummahnow.net' }), 'https://videos.api.qa.alummahnow.net');
		assert.equal(agentResourceFor({ Issuer: 'https://auth.stage.alummahnow.net' }), 'https://videos.api.stage.alummahnow.net');
		assert.equal(agentResourceFor({ Issuer: 'http://localhost:3343' }), undefined);
		assert.equal(agentResourceFor({ Issuer: 'http://localhost:3343', AGENT_RESOURCE: 'http://127.0.0.1:3086/' }), 'http://127.0.0.1:3086');
	});

	it('accepts only a token for exactly this resource as an agent token', () => {
		const resource = 'https://videos.api.qa.alummahnow.net';
		const base = { service: 'api-videos' as const, issuer: 'https://auth.qa.alummahnow.net', authHosts: authHostsOf(brandOf()), mode: 'enforce' as const, resource };
		assert.deepEqual(checkAudience({ ...base, aud: resource }), { ok: true, mismatch: false, resource: true });
		// Another resource, an MCP audience or several audiences stay refused
		assert.equal(checkAudience({ ...base, aud: 'https://videos.api.alummahnow.net' }).ok, false);
		assert.equal(checkAudience({ ...base, aud: 'https://mcp.qa.alummahnow.net/mcp' }).ok, false);
		assert.equal(checkAudience({ ...base, aud: [resource, 'other'] }).ok, false);
		// Without `resource` a URL audience is refused, as before
		assert.equal(checkAudience({ ...base, resource: undefined, aud: resource }).ok, false);
	});

	it('reads the app, its name and the granted scopes', () => {
		assert.deepEqual(agentClaimsOf(jwt({ client_id: 'aun-cli', scope: 'videos:read videos:write bad"scope' })), { clientId: 'aun-cli', scopes: ['videos:read', 'videos:write'] });
		assert.deepEqual(
			agentClaimsOf(jwt({ client_id: CIMD, scope: 'videos:read', act: { sub: 'https://mcp.alummahnow.net/mcp', client_id: 'gateway', client_name: 'مساعد' } })),
			{ clientId: CIMD, clientName: 'مساعد', scopes: ['videos:read'], actor: 'https://mcp.alummahnow.net/mcp' },
		);
		assert.equal(agentClaimsOf(jwt({ scope: 'videos:read' })), null);
		assert.equal(agentClaimsOf('garbage'), null);
	});
});

describe('agent scope map', () => {
	it('maps routes to scopes, versioned or not, and refuses everything else', () => {
		assert.equal(agentScopeFor('GET', '/api/videos/abc'), 'videos:read');
		assert.equal(agentScopeFor('HEAD', '/api/v1/videos/abc'), 'videos:read');
		assert.equal(agentScopeFor('POST', '/api/videos/upload/pull'), 'videos:write');
		assert.equal(agentScopeFor('GET', '/api/me/billing'), null);
		assert.equal(agentScopeFor('DELETE', '/api/channels/c1'), null);
		assert.equal(agentScopeFor('GET', '/api/videos/abc/extra/deep/path'), null);
	});

	it('lists only routes with a method and an /api path', () => {
		for (const [scope, routes] of Object.entries(AGENT_SCOPE_ROUTES)) {
			assert.match(scope, /^[a-z]+:[a-z]+$/);
			for (const route of routes) assert.match(route, /^(GET|POST|PUT|PATCH|DELETE|HEAD) \/api\/[^\s]+$/, route);
		}
	});

	it('counts everything but reads as a write', () => {
		assert.equal(isAgentWrite('GET'), false);
		assert.equal(isAgentWrite('HEAD'), false);
		assert.equal(isAgentWrite('POST'), true);
		assert.equal(isAgentWrite('DELETE'), true);
	});
});

describe('agent block list', () => {
	it('blocks a client and every subdomain of a blocked domain, and fails closed', async () => {
		const kv = new MemoryKv();
		assert.equal(await isAgentClientDenied(kv, CIMD), false);
		await kv.put(denyDomainKey('claude.ai'), JSON.stringify({ by: 'a', at: 'now' }));
		assert.equal(await isAgentClientDenied(kv, CIMD), true);
		assert.equal(await isAgentClientDenied(kv, 'aun-cli'), false);
		await kv.put(denyClientKey('aun-cli'), JSON.stringify({ by: 'a', at: 'now' }));
		assert.equal(await isAgentClientDenied(kv, 'aun-cli'), true);
		kv.failing = true;
		await assert.rejects(isAgentClientDenied(kv, 'aun-cli'));
		await assert.rejects(isAgentClientDenied(undefined, 'aun-cli'));
	});
});

describe('gateAgentCall', () => {
	it('answers 404 feature_off while the switch is off', async () => {
		const { env } = await setup({ switchOn: false });
		const res = await call(appFor(caller()), env, 'GET', '/api/videos/v1');
		assert.equal(res.status, 404);
		assert.equal(((await res.json()) as { code: string }).code, 'feature_off');
	});

	it('refuses a route closed to agents, and one whose scope was not granted', async () => {
		const { env } = await setup();
		const closed = await call(appFor(caller()), env, 'GET', '/api/me/billing');
		assert.equal(closed.status, 403);
		assert.equal(((await closed.json()) as { code: string }).code, 'insufficient_scope');
		const missing = await call(appFor(caller({ scopes: ['videos:read'] })), env, 'DELETE', '/api/videos/v1');
		assert.equal(missing.status, 403);
		assert.match(missing.headers.get('WWW-Authenticate') ?? '', /insufficient_scope/);
		assert.equal(((await missing.json()) as { scope: string }).scope, 'videos:delete');
	});

	it('refuses a blocked app, and answers 503 when the block list is unreadable', async () => {
		const { env, kv } = await setup();
		await kv.put(denyDomainKey('claude.ai'), JSON.stringify({ by: 'a', at: 'now' }));
		const blocked = await call(appFor(caller()), env, 'GET', '/api/videos/v1');
		assert.equal(blocked.status, 403);
		assert.equal(((await blocked.json()) as { code: string }).code, 'agent_client_blocked');
		kv.failing = true;
		assert.equal((await call(appFor(caller({ clientId: 'aun-cli' })), env, 'GET', '/api/videos/v1')).status, 503);
	});

	it('refuses a caller without agent access, and follows overrides', async () => {
		const { env, db } = await setup();
		const denied = await call(appFor(caller({ userId: 'u_plain' })), env, 'GET', '/api/videos/v1');
		assert.equal(denied.status, 403);
		assert.equal(((await denied.json()) as { code: string }).code, 'agent_access_denied');
		await setAgentOverride(db, 'u_plain', 'allow', 'admin-1');
		assert.equal((await call(appFor(caller({ userId: 'u_plain' })), env, 'GET', '/api/videos/v1')).status, 200);
		await setAgentOverride(db, 'u_agent', 'deny', 'admin-1');
		assert.equal((await call(appFor(caller()), env, 'GET', '/api/videos/v1')).status, 403);
	});

	it('lets Studio’s own sign-in through without a block-list read, on agent routes only', async () => {
		const { env, kv } = await setup();
		kv.failing = true;
		const studio = caller({ clientId: 'aun-studio-desktop', scopes: 'all', via: 'studio' });
		assert.equal((await call(appFor(studio), env, 'DELETE', '/api/videos/v1')).status, 200);
		assert.equal((await call(appFor(studio), env, 'GET', '/api/me/billing')).status, 403);
	});

	it('passes, with the agent on the context and the minute window in X-RateLimit-*', async () => {
		const { env } = await setup();
		const res = await call(appFor(caller({ clientName: 'Claude' })), env, 'GET', '/api/videos/v1');
		assert.equal(res.status, 200);
		const { agent } = (await res.json()) as { agent: { clientId: string; clientName: string; scope: string; via: string; access: { via: string } } };
		assert.equal(agent.clientId, CIMD);
		assert.equal(agent.clientName, 'Claude');
		assert.equal(agent.scope, 'videos:read');
		assert.equal(agent.access.via, 'tier');
		assert.equal(res.headers.get('X-RateLimit-Limit'), '3');
		assert.equal(res.headers.get('X-RateLimit-Remaining'), '2');
		assert.equal(res.headers.get('X-RateLimit-Reset'), String(Math.floor(NOW / 60_000) * 60 + 60));
	});

	it('limits requests per minute, then writes per day', async () => {
		const { env } = await setup();
		const app = appFor(caller());
		for (let i = 0; i < 3; i++) assert.equal((await call(app, env, 'GET', '/api/videos/v1')).status, 200);
		const over = await call(app, env, 'GET', '/api/videos/v1');
		assert.equal(over.status, 429);
		assert.equal(((await over.json()) as { code: string }).code, 'rate_limited');
		assert.equal(over.headers.get('Retry-After'), '30');
		// The next minute, writes: 2 a day
		const later = appFor(caller(), NOW + 60_000);
		assert.equal((await call(later, env, 'POST', '/api/videos/upload/pull')).status, 200);
		assert.equal((await call(later, env, 'POST', '/api/videos/upload/pull')).status, 200);
		const quota = await call(later, env, 'POST', '/api/videos/upload/pull');
		assert.equal(quota.status, 429);
		const body = (await quota.json()) as { code: string; limit: number };
		assert.equal(body.code, 'agent_quota_daily');
		assert.equal(body.limit, 2);
	});

	it('uses the read or the write edge ceiling, keyed by the caller', async () => {
		const { env, read, write } = await setup();
		await call(appFor(caller()), env, 'GET', '/api/videos/v1');
		await call(appFor(caller()), env, 'POST', '/api/videos/upload/pull');
		assert.deepEqual(read.keys, ['agent:u_agent']);
		assert.deepEqual(write.keys, ['agent:u_agent']);
		write.allow = false;
		assert.equal((await call(appFor(caller()), env, 'POST', '/api/videos/upload/pull')).status, 429);
	});

	it('counts requests per app for the admin, and sweeps expired windows', async () => {
		const { env, db, d1 } = await setup();
		await call(appFor(caller()), env, 'GET', '/api/videos/v1');
		await call(appFor(caller({ clientId: 'aun-cli' })), env, 'GET', '/api/videos/v1');
		await call(appFor(caller({ clientId: 'aun-cli' }), NOW + 60_000), env, 'GET', '/api/videos/v1');
		const usage = await agentUsageByClient(db, 7, NOW);
		assert.deepEqual(usage.clients, [
			{ clientId: 'aun-cli', requests: 2, users: 1, lastDay: '2026-12-03' },
			{ clientId: CIMD, requests: 1, users: 1, lastDay: '2026-12-03' },
		]);
		// The usage read is a range on the bucket index
		d1.trace = [];
		await agentUsageByClient(db, 7, NOW);
		assert.ok(d1.plan(d1.trace[0]!).some((line) => line.includes('idx_agent_usage_bucket')));
		// Minute windows go after two minutes, the per-app days after 31 days
		assert.equal(await sweepAgentUsage(db, NOW + 5 * 60_000), 2);
		assert.equal(await sweepAgentUsage(db, NOW + 40 * 86_400_000), 2);
		assert.equal(d1.count('agent_usage'), 0);
		assert.equal(usageBuckets(NOW).minute.retryAfter, 30);
	});
});
