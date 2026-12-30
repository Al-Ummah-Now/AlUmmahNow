/**
 * Release smoke for apps/mcp, the agent connector (wiki AUN-AGENTS §3.2), run right after its
 * `wrangler deploy` in release.yml and deploy.yml (QA):
 *
 *   node --experimental-strip-types scripts/release/mcp-smoke.ts --env qa|stage|production
 *
 *   - /health answers 200 with the server version
 *   - the protected resource metadata (RFC 9728) names this env's resource and its Auth server
 *   - POST /mcp without a token is 401 with the challenge pointing at that metadata, so a client
 *     can find where to sign in
 *   - a browser origin that is not allowed is 403 (the Worker owns the host and checks origins)
 * Read only: no token, no tool call. Exits 1 with every failure listed; the workflow then rolls the
 * MCP Worker back.
 *
 * A custom domain attached by this very deploy (the first release of an env) can take a few minutes
 * to serve, so the run first waits up to ~3 min for the host to answer (as short-links-smoke.ts and
 * status-smoke.ts do). If it never does, nothing is checked and the run ends with a warning (exit 0).
 */
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { withClosedBodies } from './closed-bodies.ts';
import { waitForHost, type SmokeDeps } from './status-smoke.ts';

export type McpEnv = 'qa' | 'stage' | 'production';

export const MCP_HOSTS: Record<McpEnv, { origin: string; issuer: string }> = {
	production: { origin: 'https://mcp.alummahnow.net', issuer: 'https://auth.alummahnow.net' },
	stage: { origin: 'https://mcp.stage.alummahnow.net', issuer: 'https://auth.stage.alummahnow.net' },
	qa: { origin: 'https://mcp.qa.alummahnow.net', issuer: 'https://auth.qa.alummahnow.net' },
};

export const MCP_WORKERS: Record<McpEnv, string> = {
	production: 'al-ummah-now-mcp',
	stage: 'al-ummah-now-mcp-stage',
	qa: 'al-ummah-now-mcp-qa',
};

export interface SmokeResult {
	name: string;
	ok: boolean;
	detail: string;
}

const UA = { 'User-Agent': 'al-ummah-release-smoke' };

/** A JSON-RPC body a 2025-11-25 client would send first. */
const INITIALIZE = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'al-ummah-release-smoke', version: '1' } } });

export async function mcpSmoke(env: McpEnv, deps: { fetch: typeof fetch }): Promise<SmokeResult[]> {
	return withClosedBodies(deps.fetch, (fetch) => checkMcp(env, { fetch }));
}

async function checkMcp(env: McpEnv, deps: { fetch: typeof fetch }): Promise<SmokeResult[]> {
	const { origin, issuer } = MCP_HOSTS[env];
	const resource = `${origin}/mcp`;
	const metadata = `${origin}/.well-known/oauth-protected-resource/mcp`;
	const out: SmokeResult[] = [];
	const check = async (name: string, fn: () => Promise<string>) => {
		try {
			out.push({ name, ok: true, detail: await fn() });
		} catch (error) {
			out.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
		}
	};
	const post = (headers: Record<string, string>) =>
		deps.fetch(resource, { method: 'POST', redirect: 'manual', headers: { ...UA, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: INITIALIZE });

	await check('health', async () => {
		const res = await deps.fetch(`${origin}/health`, { headers: UA });
		const body = (await res.json().catch(() => ({}))) as { ok?: boolean; version?: string };
		if (res.status !== 200 || body.ok !== true) throw new Error(`got ${res.status}`);
		return `200, version ${body.version ?? '?'}`;
	});
	await check('protected resource metadata names the resource and Auth', async () => {
		const res = await deps.fetch(metadata, { headers: UA });
		const doc = (await res.json().catch(() => ({}))) as { resource?: string; authorization_servers?: string[] };
		if (res.status !== 200) throw new Error(`got ${res.status}`);
		if (doc.resource !== resource) throw new Error(`resource is ${doc.resource}, expected ${resource}`);
		if (!doc.authorization_servers?.includes(issuer)) throw new Error(`authorization_servers ${JSON.stringify(doc.authorization_servers)} lack ${issuer}`);
		return `${doc.resource} at ${issuer}`;
	});
	await check('no token → 401 with the sign-in challenge', async () => {
		const res = await post({});
		const challenge = res.headers.get('www-authenticate') ?? '';
		if (res.status !== 401) throw new Error(`expected 401, got ${res.status}`);
		if (!challenge.startsWith('Bearer ') || !challenge.includes(`resource_metadata="${metadata}"`)) throw new Error(`challenge is "${challenge}"`);
		return '401 Bearer resource_metadata';
	});
	await check('an origin that is not allowed → 403', async () => {
		const res = await post({ Origin: 'https://not-allowed.example' });
		if (res.status !== 403) throw new Error(`expected 403, got ${res.status}`);
		return '403';
	});
	return out;
}

export interface McpReport {
	/** The host never answered (DNS / certificate of a new custom domain not live yet): nothing was checked */
	unreachable: boolean;
	results: SmokeResult[];
}

/** Waits for a newly attached host to answer at all, then runs the checks. */
export async function mcpReport(env: McpEnv, deps: Pick<SmokeDeps, 'fetch' | 'sleep' | 'reachAttempts'>): Promise<McpReport> {
	const base = MCP_HOSTS[env].origin;
	const reach = await waitForHost(`${base}/health`, deps as SmokeDeps);
	if (!reach.reached) return { unreachable: true, results: [{ name: `${base} answers`, ok: false, detail: reach.last }] };
	return { unreachable: false, results: await mcpSmoke(env, { fetch: deps.fetch }) };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const i = process.argv.indexOf('--env');
	const env = (i >= 0 ? process.argv[i + 1] : '') as McpEnv;
	if (!(env in MCP_HOSTS)) {
		process.stderr.write('usage: mcp-smoke.ts --env qa|stage|production\n');
		process.exit(2);
	}
	mcpReport(env, { fetch, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }).then(({ unreachable, results }) => {
		if (unreachable) {
			console.log(`::warning::MCP smoke (${env}) skipped: ${MCP_HOSTS[env].origin} did not answer in ~3 min (${results[0].detail}); a newly attached custom domain can take longer. The Worker is deployed.`);
			return;
		}
		for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}: ${r.detail}`);
		if (results.some((r) => !r.ok)) {
			console.error(`::error::MCP smoke (${env}) failed`);
			process.exit(1);
		}
	});
}
