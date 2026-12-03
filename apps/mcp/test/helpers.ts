/**
 * Test doubles: KV in memory, tokens with readable claims (signature checks replaced), a fake Auth
 * token endpoint and a fake videos API.
 */
import { __setVerifierForTests } from '../src/auth/token';
import { clearExchangeCache } from '../src/auth/exchange';
import { clearRevocationCache } from '../src/auth/revocation';
import { __clearSecretCache, type Env } from '../src/env';

export const ISSUER = 'https://auth.qa.alummahnow.net';
export const RESOURCE = 'https://mcp.qa.alummahnow.net/mcp';
export const VIDEOS = 'https://videos.api.qa.alummahnow.net';

export class MemoryKV {
	readonly data = new Map<string, string>();
	async get(key: string, opts?: { type?: string } | string): Promise<unknown> {
		const v = this.data.get(key);
		if (v === undefined) return null;
		const type = typeof opts === 'string' ? opts : opts?.type;
		return type === 'json' ? JSON.parse(v) : v;
	}
	async put(key: string, value: string): Promise<void> {
		this.data.set(key, value);
	}
	async delete(key: string): Promise<void> {
		this.data.delete(key);
	}
}

export function makeEnv(overrides: Partial<Env> = {}): Env & { kv: { revocations: MemoryKV; sessions: MemoryKV; idempotency: MemoryKV } } {
	const revocations = new MemoryKV();
	const sessions = new MemoryKV();
	const idempotency = new MemoryKV();
	return {
		ENVIRONMENT: 'qa',
		MCP_RESOURCE: RESOURCE,
		OPENAUTH_ISSUER: ISSUER,
		VIDEOS_API_RESOURCE: VIDEOS,
		AGENT_MCP_CLIENT_ID: 'mcp-gateway-qa',
		AGENT_MCP_CLIENT_SECRET: 'gateway-secret',
		MCP_STATE_KEY: 'state-key-for-tests',
		TOKEN_REVOCATIONS: revocations as unknown as KVNamespace,
		MCP_SESSIONS_KV: sessions as unknown as KVNamespace,
		IDEMPOTENCY_KV: idempotency as unknown as KVNamespace,
		...overrides,
		kv: { revocations, sessions, idempotency },
	};
}

const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

/** A token whose claims the faked verifier accepts (properties.id = the user). */
export function token(claims: Record<string, unknown> = {}): string {
	const now = Math.floor(Date.now() / 1000);
	const payload = {
		iss: ISSUER,
		aud: RESOURCE,
		sub: 'user:usr_1',
		type: 'user',
		properties: { id: 'usr_1', email: 'person@example.com' },
		client_id: 'https://claude.ai/oauth/claude-code-client-metadata',
		scope: 'openid offline_access channels:read videos:read',
		iat: now,
		auth_time: now,
		exp: now + 900,
		sid: 'sess_1',
		jti: `jti_${Math.random().toString(36).slice(2)}`,
		...claims,
	};
	return `${b64url('{"alg":"ES256"}')}.${b64url(JSON.stringify(payload))}.sig`;
}

export function resetAll(): void {
	clearExchangeCache();
	clearRevocationCache();
	__clearSecretCache();
	__setVerifierForTests(ISSUER, async (t) => {
		if (t === 'bad') return { ok: false };
		const payload = JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8'));
		return { ok: true, userId: payload.properties.id, email: payload.properties.email };
	});
}

export interface Recorded {
	method: string;
	url: string;
	headers: Headers;
	body: string;
}

/** Fake Auth /token (exchange) and videos API, recording every call. */
export function fakeBackends(api: (req: Request, url: URL) => Response | Promise<Response>, opts: { exchange?: (req: Request) => Response | Promise<Response> } = {}) {
	const authCalls: Recorded[] = [];
	const apiCalls: Recorded[] = [];
	const record = async (req: Request, list: Recorded[]) => list.push({ method: req.method, url: req.url, headers: req.headers, body: req.body ? await req.clone().text() : '' });
	return {
		authCalls,
		apiCalls,
		fetch: async (req: Request) => {
			await record(req, authCalls);
			if (opts.exchange) return opts.exchange(req);
			return Response.json({ access_token: 'videos-token', token_type: 'Bearer', expires_in: 900, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token' });
		},
		apiFetch: async (req: Request) => {
			await record(req, apiCalls);
			return api(req, new URL(req.url));
		},
	};
}

export const MODERN_META = {
	'io.modelcontextprotocol/protocolVersion': '2026-07-28',
	'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
	'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
};

let nextId = 1;

/** A 2026-07-28 POST /mcp with matching headers. */
export function modernRequest(method: string, params: Record<string, unknown> = {}, opts: { token?: string; headers?: Record<string, string>; meta?: Record<string, unknown> } = {}): Request {
	const body = { jsonrpc: '2.0', id: nextId++, method, params: { ...params, _meta: opts.meta ?? MODERN_META } };
	return new Request(RESOURCE, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			'MCP-Protocol-Version': '2026-07-28',
			'Mcp-Method': method,
			...(method === 'tools/call' ? { 'Mcp-Name': String(params.name) } : {}),
			...(opts.token === '' ? {} : { Authorization: `Bearer ${opts.token ?? token()}` }),
			...(opts.headers ?? {}),
		},
		body: JSON.stringify(body),
	});
}

/** A 2025-11-25 POST /mcp. */
export function legacyRequest(method: string, params: Record<string, unknown> = {}, opts: { token?: string; headers?: Record<string, string>; notification?: boolean } = {}): Request {
	const body = { jsonrpc: '2.0', ...(opts.notification ? {} : { id: nextId++ }), method, params };
	return new Request(RESOURCE, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			...(method === 'initialize' ? {} : { 'MCP-Protocol-Version': '2025-11-25' }),
			Authorization: `Bearer ${opts.token ?? token()}`,
			...(opts.headers ?? {}),
		},
		body: JSON.stringify(body),
	});
}

export const TWO_CHANNELS = {
	success: true,
	data: [
		{ id: 'ch_a', userId: 'usr_1', name: 'Channel A', handle: 'chana', isMain: true, role: 'owner', capabilities: [] },
		{ id: 'ch_b', userId: 'usr_2', name: 'Channel B', handle: 'chanb', isMain: false, role: 'editor', capabilities: [] },
	],
};
export const ONE_CHANNEL = { success: true, data: [TWO_CHANNELS.data[0]] };

/**
 * Fake Auth for the /connect sign-in check: the code exchange answers a token naming `person`
 * (audience: the gateway's client), recording each request.
 */
export function fakeConnectAuth(person: string | (() => string), opts: { aud?: string; status?: number } = {}) {
	const calls: Recorded[] = [];
	return {
		calls,
		fetch: async (req: Request) => {
			calls.push({ method: req.method, url: req.url, headers: req.headers, body: await req.clone().text() });
			if (opts.status) return new Response('{"error":"invalid_grant"}', { status: opts.status });
			const id = typeof person === 'string' ? person : person();
			return Response.json({ access_token: token({ aud: opts.aud ?? 'mcp-gateway-qa', client_id: 'mcp-gateway-qa', scope: 'openid', properties: { id, email: `${id}@example.com` } }), token_type: 'bearer' });
		},
	};
}

/** The browser cookie a /connect response set, as a Cookie header value. */
export function cookieOf(res: Response): string {
	const set = res.headers.get('Set-Cookie') ?? '';
	return set.split(';')[0] ?? '';
}

/**
 * Opens a relay link as a browser signed in as `person`: GET → Auth (silent) → callback → the page.
 * Returns the browser's cookie and every response.
 */
export async function openRelay(
	route: (request: Request, env: Env, deps?: { fetch?: (r: Request) => Promise<Response> }) => Promise<Response>,
	env: Env,
	link: string,
	person: string,
	headers: Record<string, string> = {},
) {
	const auth = fakeConnectAuth(person);
	const start = await route(new Request(link, { headers }), env, auth);
	const cookie = cookieOf(start);
	const authorize = new URL(start.headers.get('Location') ?? '');
	const callback = new URL(authorize.searchParams.get('redirect_uri') ?? 'https://invalid.example');
	callback.searchParams.set('code', 'code-1');
	callback.searchParams.set('state', authorize.searchParams.get('state') ?? '');
	const back = await route(new Request(callback.toString(), { headers: { Cookie: cookie, ...headers } }), env, auth);
	const page = back.status === 303 ? await route(new Request(back.headers.get('Location') ?? '', { headers: { Cookie: cookie, ...headers } }), env, auth) : back;
	return { start, authorize, back, page, cookie, auth };
}
