/**
 * AUN-AGENTS-LOCAL §4.3 (AGT-D17): Studio's own sign-in marks an assistant's call with
 * X-AUN-Agent. api-videos honours the marker only on a verified Studio desktop token: the agent
 * gate, the agent limits, and a request origin that says "via <assistant> in Studio".
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, MemoryQueue } from './helpers';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { setAgentOverride } from '../src/lib/agents/access';
import { gateAgentCall } from '../src/lib/agents/gate';
import { agentCallerOf, studioAgentClientIds, type VerifiedTokenFacts } from '../src/lib/agents/studio';
import { forgetFeatureCaches } from '../src/lib/features';
import { FIRST_PARTY_CLIENT_IDS, auditViaLabel, forgetFeatureSwitches, writeFeatureSwitch, type RequestOrigin } from '@al-ummah/shared-types';
import { currentRequestOrigin, runWithErrorTrail } from '@al-ummah/shared-types/error-trail';
import { brandOf } from '@al-ummah/tenancy';

const NOW = Date.UTC(2026, 11, 8, 12, 0, 30);
const ISSUER = 'https://auth.alummahnow.net';
const STUDIO = FIRST_PARTY_CLIENT_IDS.production.studioDesktop;
const WEB = FIRST_PARTY_CLIENT_IDS.production.web;
const BASE_ORIGIN: RequestOrigin = { surface: 'macos', app: 'aun-studio-mac', source: 'direct', device: 'desktop' };

beforeEach(() => {
	forgetFeatureCaches();
	forgetFeatureSwitches();
});
afterEach(() => {
	forgetFeatureCaches();
	forgetFeatureSwitches();
});

class Limiter {
	keys: string[] = [];
	async limit({ key }: { key: string }) {
		this.keys.push(key);
		return { success: true };
	}
}

async function setup(options: { switchOn?: boolean } = {}) {
	const d1 = new SqliteD1();
	const db = d1 as unknown as D1Database;
	await saveTier(db, 'agents-tier', { name: 'Agents', perHour: 5, perDay: 10, maxConcurrent: 2, agentAccess: true, agentRequestsPerMinute: 3, agentWritesPerDay: 2 }, 'admin-1', { create: true });
	await saveTier(db, 'plain-tier', { name: 'Plain', perHour: 5, perDay: 10, maxConcurrent: 2 }, 'admin-1', { create: true });
	await assignTier(db, 'u_agent', 'agents-tier', 'admin-1');
	await assignTier(db, 'u_plain', 'plain-tier', 'admin-1');
	const read = new Limiter();
	const write = new Limiter();
	const kv = { get: async () => null };
	const env = { SEARCH_DB: db, TOKEN_REVOCATIONS: kv, AGENT_READ_LIMITER: read, AGENT_WRITE_LIMITER: write, global_settings: new MemoryBucket(), queue: new MemoryQueue(), ENVIRONMENT: 'test' };
	if (options.switchOn !== false) {
		await writeFeatureSwitch(env as never, { key: 'agentAccess', enabled: true, expectedVersion: 0, actorId: 'admin-1', currentStored: false });
		forgetFeatureSwitches();
	}
	return { d1, db, read, write, env };
}

const token = (over: Partial<VerifiedTokenFacts> = {}): VerifiedTokenFacts => ({ sub: 'u_agent', roles: [], iss: ISSUER, clientId: STUDIO, ...over });

/** What auth middleware does with a verified token, inside the request's error trail. */
function appFor(facts: VerifiedTokenFacts) {
	const app = new Hono();
	app.use('*', (ctx, next) =>
		runWithErrorTrail({ origin: { ...BASE_ORIGIN } }, async () => {
			const caller = agentCallerOf(ctx, facts);
			const refused = caller ? await gateAgentCall(ctx, caller, NOW) : null;
			return refused ?? next();
		}),
	);
	app.all('*', (ctx) => ctx.json({ success: true, agent: ctx.get('agent') ?? null, origin: currentRequestOrigin() ?? null }));
	return app;
}

type Body = { success?: boolean; code?: string; agent: { clientId: string; via: string; agentName?: string; scopes: unknown } | null; origin: RequestOrigin | null };

const call = async (facts: VerifiedTokenFacts, env: unknown, method: string, path: string, agent?: string) => {
	const res = await appFor(facts).request(path, { method, headers: agent === undefined ? {} : { 'X-AUN-Agent': agent } }, env as never);
	return { res, body: (await res.json()) as Body };
};

const usageRows = (d1: SqliteD1, userId: string) =>
	(d1 as unknown as { db: { prepare(sql: string): { all(...a: unknown[]): { bucket: string; count: number }[] } } }).db
		.prepare('SELECT bucket, count FROM agent_usage WHERE user_id = ? ORDER BY bucket')
		.all(userId);

describe('Studio client ids', () => {
	it('are the desktop Studio PKCE client of each environment (Windows, Linux and the Mac share it)', () => {
		assert.deepEqual(studioAgentClientIds('https://auth.alummahnow.net', brandOf()), ['950e2b3b-6353-4472-affe-7c1f57f4e6a4']);
		assert.deepEqual(studioAgentClientIds('https://auth.stage.alummahnow.net', brandOf()), ['950e2b3b-6353-4472-affe-7c1f57f4e6a4']);
		assert.deepEqual(studioAgentClientIds('https://auth.qa.alummahnow.net', brandOf()), ['29b4792a-caad-4814-a83f-4337bc6a1aeb']);
		assert.deepEqual(studioAgentClientIds('https://auth.example.com', brandOf()), []);
		assert.deepEqual(studioAgentClientIds(undefined, brandOf()), []);
	});
});

describe('X-AUN-Agent on Studio’s sign-in', () => {
	it('gates, counts and stamps a marked Studio call', async () => {
		const { env, d1, write } = await setup();
		const { res, body } = await call(token(), env, 'POST', '/api/videos/upload/pull', 'Claude');
		assert.equal(res.status, 200);
		assert.equal(body.agent?.via, 'studio');
		assert.equal(body.agent?.clientId, STUDIO);
		assert.equal(body.agent?.agentName, 'Claude');
		assert.equal(body.agent?.scopes, 'all');
		assert.deepEqual(body.origin, { ...BASE_ORIGIN, clientId: STUDIO, agentName: 'Claude', agentReported: true });
		assert.equal(auditViaLabel(body.origin, 'en'), 'via Claude in Studio');
		assert.equal(auditViaLabel(body.origin, 'ar'), 'عبر Claude في الاستوديو');
		// Counted like any agent call: the edge ceiling, the minute window, the day's writes, the app's day
		assert.deepEqual(write.keys, ['agent:u_agent']);
		const rows = usageRows(d1, 'u_agent');
		assert.equal(rows.find((r) => r.bucket.startsWith('m:'))?.count, 1);
		assert.equal(rows.find((r) => r.bucket.startsWith('d:'))?.count, 1);
		assert.ok(rows.some((r) => r.bucket.endsWith(`:${STUDIO}`)));
		assert.equal(res.headers.get('X-RateLimit-Limit'), '3');
	});

	it('stops at the agent limits: writes per day, then requests per minute', async () => {
		const { env } = await setup();
		for (let i = 0; i < 2; i++) assert.equal((await call(token(), env, 'POST', '/api/videos/upload/pull', 'Claude')).res.status, 200);
		const daily = await call(token(), env, 'POST', '/api/videos/upload/pull', 'Claude');
		assert.equal(daily.res.status, 429);
		assert.equal(daily.body.code, 'agent_quota_daily');
		// The third request of the minute was the refused write; the fourth is over the minute window
		const minute = await call(token(), env, 'GET', '/api/videos/v1', 'Claude');
		assert.equal(minute.res.status, 429);
		assert.equal(minute.body.code, 'rate_limited');
	});

	it('decodes a percent-encoded Arabic name, strips control and bidi characters and caps it at 64', async () => {
		const { env } = await setup();
		const arabic = encodeURIComponent('مساعد\u202E\u0007 الكتابة\n');
		const { body } = await call(token(), env, 'GET', '/api/videos/v1', arabic);
		assert.equal(body.agent?.agentName, 'مساعد الكتابة');
		assert.equal(auditViaLabel(body.origin, 'ar'), 'عبر مساعد الكتابة في الاستوديو');
		const long = await call(token(), env, 'GET', '/api/videos/v2', encodeURIComponent('ع'.repeat(100)));
		assert.equal(long.body.agent?.agentName, 'ع'.repeat(64));
		const broken = await call(token(), env, 'GET', '/api/videos/v3', 'Claude%ZZ %D8%B9');
		assert.equal(broken.body.agent?.agentName, 'Claude%ZZ ع');
	});

	it('answers 404 feature_off when the switch is off or the caller may not use agents', async () => {
		const off = await setup({ switchOn: false });
		const switchOff = await call(token(), off.env, 'GET', '/api/videos/v1', 'Claude');
		assert.equal(switchOff.res.status, 404);
		assert.equal(switchOff.body.code, 'feature_off');

		const { env, db } = await setup();
		const plain = await call(token({ sub: 'u_plain' }), env, 'GET', '/api/videos/v1', 'Claude');
		assert.equal(plain.res.status, 404);
		assert.equal(plain.body.code, 'feature_off');
		await setAgentOverride(db, 'u_agent', 'deny', 'admin-1');
		forgetFeatureCaches();
		const denied = await call(token(), env, 'GET', '/api/videos/v1', 'Claude');
		assert.equal(denied.res.status, 404);
		assert.equal(denied.body.code, 'feature_off');
	});

	it('keeps routes closed to agents closed to a marked Studio call', async () => {
		const { env } = await setup();
		const { res, body } = await call(token(), env, 'GET', '/api/me/billing', 'Claude');
		assert.equal(res.status, 403);
		assert.equal(body.code, 'insufficient_scope');
	});

	it('leaves an unmarked (or blank-marked) Studio call as the person’s own', async () => {
		const { env, d1 } = await setup({ switchOn: false });
		for (const marker of [undefined, '', '   ', encodeURIComponent('\u200B\u202E'), '%00%07']) {
			const { res, body } = await call(token(), env, 'GET', '/api/me/billing', marker);
			assert.equal(res.status, 200, String(marker));
			assert.equal(body.agent, null);
			assert.deepEqual(body.origin, BASE_ORIGIN);
			assert.equal(auditViaLabel(body.origin, 'en'), undefined);
		}
		assert.equal(usageRows(d1, 'u_agent').length, 0);
	});

	it('ignores the marker on any other token: web, unknown issuer, no client', async () => {
		const { env, d1 } = await setup({ switchOn: false });
		for (const facts of [token({ clientId: WEB }), token({ clientId: FIRST_PARTY_CLIENT_IDS.qa.studioDesktop }), token({ iss: 'https://auth.example.com' }), token({ clientId: undefined })]) {
			const { res, body } = await call(facts, env, 'GET', '/api/me/billing', 'Claude');
			assert.equal(res.status, 200);
			assert.equal(body.agent, null);
			assert.equal(body.origin?.agentName, undefined);
			assert.equal(body.origin?.agentReported, undefined);
		}
		assert.equal(usageRows(d1, 'u_agent').length, 0);
	});

	it('an agent token keeps its own app and never takes Studio’s marker', async () => {
		const { env } = await setup();
		const facts = token({ clientId: undefined, agent: { clientId: 'aun-cli', scopes: ['videos:read'] } });
		const { res, body } = await call(facts, env, 'GET', '/api/videos/v1', 'Spoofed');
		assert.equal(res.status, 200);
		assert.equal(body.agent?.via, 'token');
		assert.equal(body.agent?.agentName, undefined);
		assert.equal(body.origin?.surface, 'api');
		assert.equal(body.origin?.agentReported, undefined);
		assert.equal(auditViaLabel(body.origin, 'en'), 'via aun-cli');
	});
});
