/**
 * Streamable HTTP on POST /mcp, both protocol eras (wiki AUN-AGENTS §4.1, AGT-D13):
 *
 * - 2026-07-28 (primary, stateless): every request names its version, client and capabilities in
 *   `params._meta`; `MCP-Protocol-Version`, `Mcp-Method` and (tools/call) `Mcp-Name` must match
 *   the body (-32020 otherwise); `server/discover`; results carry `resultType`; questions go back
 *   as `input_required` (MRTR) with a signed `requestState`; unknown methods are HTTP 404.
 * - 2025-11-25 and earlier (compat): `initialize` opens an optional KV session (Mcp-Session-Id);
 *   calls without a session work too (stateless clients); confirmations use `confirm_token`.
 * - A version this server does not speak: HTTP 400, -32022, with the supported list.
 *
 * Every POST needs a valid MCP-audience token (401 with the PRM challenge otherwise). GET is 405
 * (no server push, so no Durable Objects); DELETE ends a 2025-11-25 session.
 */
import { isApiClientError } from '@al-ummah/api-client';
import { apiErrorMessage } from '@al-ummah/shared-types';
import { brandName, brandOfEnv, brandText, type Brand } from '@al-ummah/tenancy';
import { insufficientScopeChallenge, unauthorizedChallenge } from '../auth/challenge';
import { ExchangeError, type ExchangeDeps } from '../auth/exchange';
import { checkToken, type Principal } from '../auth/token';
import { copy } from '../copy';
import { SERVER_NAME, SERVER_VERSION, type Env } from '../env';
import { logger } from '../logger';
import { createToolContext } from '../tools/context';
import { buildRegistry, describeTool, isVisible, type Registry } from '../tools/registry';
import { Cancelled, ConfirmationNeeded, InputRequired, ToolError, type Lang, type ToolDef } from '../tools/types';
import { decodeHeaderValue, isNotification, isRequestShape, rpcError, rpcResult, RPC, type JsonRpcRequest } from './jsonrpc';
import { createSession, deleteSession, loadSession } from './sessions';
import {
	argsHash,
	canSignState,
	consumeConfirmToken,
	CONFIRM_TTL_S,
	idempotencyStoreKey,
	issueConfirmToken,
	readIdempotent,
	readState,
	signState,
	writeIdempotent,
	type InputResponse,
} from './state';

export const MODERN_VERSION = '2026-07-28';
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
export const SUPPORTED_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS];
/** The version a request without any version header is taken to speak (Streamable HTTP rule) */
const UNVERSIONED_DEFAULT = '2025-03-26';

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';
/**
 * Room for a 16 MiB caption file (aun_upload_captions) as JSON text: JSON keeps Arabic as it is and
 * escapes only line breaks and quotes, so a quarter more is plenty.
 */
const MAX_BODY_BYTES = 20 * 1024 * 1024;

const serverInfo = (brand: Brand) => ({ name: SERVER_NAME, title: brandName(brand, 'en'), version: SERVER_VERSION });

const INSTRUCTIONS: Record<Lang, string> = {
	en: '{brand} Studio for your own channels: uploads, channel profile and team, upload defaults. Start with aun_whoami to see the account, the access granted and the channels you can act as. Tools act only with the person’s own access; risky changes are confirmed by the person.',
	ar: 'استوديو {brand} لقنواتك: الرفع وملف القناة وفريقها وإعدادات الرفع الافتراضية. ابدأ بالأداة aun_whoami لمعرفة الحساب والصلاحيات الممنوحة والقنوات التي يمكنك العمل باسمها. تعمل الأدوات بصلاحيات الشخص نفسه فقط، ويؤكد الشخص التغييرات الحساسة.',
};

const CORS_ALLOW_HEADERS = 'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, X-App-Locale, Last-Event-ID';
const CORS_EXPOSE_HEADERS = 'Mcp-Session-Id, WWW-Authenticate';

export interface HandlerDeps extends ExchangeDeps {
	registry?: Registry;
	apiFetch?: (request: Request) => Promise<Response>;
	now?: () => number;
}

// tenant-safe: the tools are code
let defaultRegistry: Registry | null = null;
const registryOf = (deps: HandlerDeps) => deps.registry ?? (defaultRegistry ??= buildRegistry());

function allowedOrigins(env: Env): Set<string> {
	const list = (env.ALLOWED_ORIGINS ?? 'https://claude.ai,https://chatgpt.com,https://chat.openai.com').split(',').map((s) => s.trim()).filter(Boolean);
	return new Set(list);
}

function corsHeaders(request: Request, env: Env): Record<string, string> {
	const origin = request.headers.get('Origin');
	if (!origin || !allowedOrigins(env).has(origin)) return {};
	return {
		'Access-Control-Allow-Origin': origin,
		'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS,
		'Access-Control-Expose-Headers': CORS_EXPOSE_HEADERS,
		'Access-Control-Allow-Methods': 'POST, DELETE, OPTIONS',
		'Access-Control-Max-Age': '600',
		Vary: 'Origin',
	};
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
}

function langOf(request: Request, principal?: Principal): Lang {
	const header = (request.headers.get('X-App-Locale') ?? '').trim().toLowerCase();
	if (header === 'ar' || header.startsWith('ar-')) return 'ar';
	if (header === 'en' || header.startsWith('en-')) return 'en';
	return principal?.locale ?? 'en';
}

type Era = { modern: true; version: typeof MODERN_VERSION; capabilities: Record<string, unknown> } | { modern: false; version: string };

type EraCheck = { ok: true; era: Era } | { ok: false; status: number; code: number; message: string; data?: unknown };

/** Which protocol era this request speaks, and whether its headers agree with its body. */
export function detectEra(request: Request, rpc: JsonRpcRequest): EraCheck {
	const header = request.headers.get('MCP-Protocol-Version')?.trim() || null;
	const meta = (rpc.params?._meta ?? {}) as Record<string, unknown>;
	const metaVersion = typeof meta[META_VERSION] === 'string' ? (meta[META_VERSION] as string) : null;
	const unsupported = (requested: string): EraCheck => ({
		ok: false,
		status: 400,
		code: RPC.UNSUPPORTED_PROTOCOL_VERSION,
		message: 'Unsupported protocol version',
		data: { supported: SUPPORTED_VERSIONS, requested },
	});

	if (rpc.method === 'initialize') {
		// The 2025 handshake: the client proposes, the server answers with one it speaks
		return { ok: true, era: { modern: false, version: '' } };
	}
	if (metaVersion !== null) {
		if (header !== null && header !== metaVersion) return { ok: false, status: 400, code: RPC.HEADER_MISMATCH, message: 'MCP-Protocol-Version does not match the request' };
		if (metaVersion === MODERN_VERSION) {
			const caps = meta[META_CAPABILITIES];
			return { ok: true, era: { modern: true, version: MODERN_VERSION, capabilities: caps && typeof caps === 'object' && !Array.isArray(caps) ? (caps as Record<string, unknown>) : {} } };
		}
		if ((LEGACY_VERSIONS as readonly string[]).includes(metaVersion)) return { ok: true, era: { modern: false, version: metaVersion } };
		return unsupported(metaVersion);
	}
	if (header !== null) {
		if (header === MODERN_VERSION) return { ok: false, status: 400, code: RPC.HEADER_MISMATCH, message: `params._meta["${META_VERSION}"] is required` };
		if ((LEGACY_VERSIONS as readonly string[]).includes(header)) return { ok: true, era: { modern: false, version: header } };
		return unsupported(header);
	}
	return { ok: true, era: { modern: false, version: UNVERSIONED_DEFAULT } };
}

/** 2026-07-28: Mcp-Method (always) and Mcp-Name (tools/call) must match the body. */
function headersMatch(request: Request, rpc: JsonRpcRequest): boolean {
	if (request.headers.get('Mcp-Method') !== rpc.method) return false;
	if (rpc.method === 'tools/call') {
		const name = decodeHeaderValue(request.headers.get('Mcp-Name'));
		if (name === null || name !== rpc.params?.name) return false;
	}
	return true;
}

/** URL elicitation declared (`elicitation: { url: {} }`). */
function takesUrls(capabilities: Record<string, unknown>): boolean {
	const e = capabilities.elicitation;
	return !!e && typeof e === 'object' && 'url' in (e as Record<string, unknown>);
}

/** Form elicitation declared (an empty `elicitation: {}` means form). */
function takesForms(capabilities: Record<string, unknown>): boolean {
	const e = capabilities.elicitation;
	if (!e || typeof e !== 'object') return false;
	const modes = e as Record<string, unknown>;
	return Object.keys(modes).length === 0 || 'form' in modes;
}

function inputResponsesOf(params: Record<string, unknown> | undefined): Record<string, InputResponse> {
	const raw = params?.inputResponses;
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
	const out: Record<string, InputResponse> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!value || typeof value !== 'object') continue;
		const v = value as Record<string, unknown>;
		if (v.action !== 'accept' && v.action !== 'decline' && v.action !== 'cancel') continue;
		out[key] = { action: v.action, ...(v.content && typeof v.content === 'object' && !Array.isArray(v.content) ? { content: v.content as Record<string, unknown> } : {}) };
	}
	return out;
}

function toolResult(structured: Record<string, unknown>, opts: { isError?: boolean; summary?: string; meta?: Record<string, unknown> } = {}): Record<string, unknown> {
	const text = JSON.stringify(structured);
	return {
		content: [...(opts.summary ? [{ type: 'text', text: opts.summary }] : []), { type: 'text', text }],
		structuredContent: structured,
		isError: opts.isError === true,
		...(opts.meta ? { _meta: opts.meta } : {}),
	};
}

interface CallOutcome {
	result: Record<string, unknown>;
	status?: number;
	headers?: Record<string, string>;
}

async function callTool(rpc: JsonRpcRequest, era: Era, principal: Principal, lang: Lang, env: Env, deps: HandlerDeps): Promise<CallOutcome | { error: { code: number; message: string } }> {
	const name = rpc.params?.name;
	const rawArgs = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
	if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) return { error: { code: RPC.INVALID_PARAMS, message: 'arguments must be an object' } };
	const tool: ToolDef | undefined = typeof name === 'string' ? registryOf(deps).get(name) : undefined;
	if (!tool) return { error: { code: RPC.INVALID_PARAMS, message: `Unknown tool: ${String(name).slice(0, 80)}` } };

	const parsed = tool.input.safeParse(rawArgs);
	if (!parsed.success) {
		const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || '(arguments)'}: ${i.message}`).join('; ');
		return { result: toolResult({ error: { code: 'invalid_arguments', message: copy('invalid_arguments', lang, { issues }) } }, { isError: true }) };
	}
	const args = parsed.data as Record<string, unknown>;

	// Step-up: the scope this call needs (RFC 6750 403 + the same challenge in _meta)
	const needed = tool.scopeFor ? tool.scopeFor(args as never) : tool.scopes[0];
	if (!principal.scopes.has(needed)) {
		const challenge = insufficientScopeChallenge(env, principal.scopes, [needed]);
		return {
			status: 403,
			headers: { 'WWW-Authenticate': challenge },
			result: toolResult({ error: { code: 'insufficient_scope', scope: needed, message: copy('insufficient_scope', lang, { scope: needed }) } }, { isError: true, meta: { 'mcp/www_authenticate': [challenge] } }),
		};
	}

	const hash = await argsHash(rawArgs);
	const idemKey = typeof args.idempotency_key === 'string' && !tool.annotations.readOnlyHint ? idempotencyStoreKey(principal.userId, tool.name, args.idempotency_key) : null;
	if (idemKey) {
		const stored = await readIdempotent(env, idemKey).catch(() => null);
		if (stored) {
			if (stored.args === hash) return { result: stored.result };
			return { result: toolResult({ error: { code: 'idempotency_conflict', message: copy('idempotency_conflict', lang) } }, { isError: true }) };
		}
	}

	const binding = { sub: principal.userId, tool: tool.name, args: hash };
	const answers: Record<string, InputResponse> = era.modern ? { ...(await readState(env, rpc.params?.requestState, binding, deps.now?.())), ...inputResponsesOf(rpc.params) } : {};
	const mrtr = era.modern && takesForms(era.capabilities) && (await canSignState(env));
	const confirmed = typeof args.confirm_token === 'string' ? await consumeConfirmToken(env, args.confirm_token, binding).catch(() => false) : false;
	const urlMode = era.modern && takesUrls(era.capabilities) && (await canSignState(env));
	const ctx = createToolContext({ env, principal, lang, answers, mrtr, urlMode, confirmed, deps: { fetch: deps.fetch, now: deps.now, apiFetch: deps.apiFetch } });

	try {
		const out = await tool.run(args as never, ctx);
		const result = toolResult(out.structured, { summary: out.summary });
		if (idemKey) await writeIdempotent(env, idemKey, { args: hash, result }).catch((error) => logger.warn('[MCP] Could not keep an idempotent result', { tool: tool.name, error: String(error) }));
		return { result };
	} catch (error) {
		if (error instanceof InputRequired && era.modern) {
			const requestState = await signState(env, { ...binding, answers }, deps.now?.());
			return { result: { resultType: 'input_required', inputRequests: { [error.key]: error.request }, ...(requestState ? { requestState } : {}) } };
		}
		if (error instanceof ConfirmationNeeded || error instanceof InputRequired) {
			const message = error instanceof ConfirmationNeeded ? error.message : String(error.request.params.message);
			const token = await issueConfirmToken(env, binding).catch(() => null);
			if (!token) return { result: toolResult({ error: { code: 'confirmation_unavailable', message: copy('confirm_unavailable', lang) } }, { isError: true }) };
			const text = copy('confirm_needed', lang, { message, token, minutes: CONFIRM_TTL_S / 60 });
			return { result: toolResult({ status: 'confirmation_required', confirm_token: token, message, expires_in: CONFIRM_TTL_S }, { summary: text }) };
		}
		if (error instanceof Cancelled) return { result: toolResult({ status: 'cancelled', message: copy('cancelled', lang) }, { summary: copy('cancelled', lang) }) };
		if (error instanceof ToolError) {
			const structured = { error: { code: error.code, message: error.message, ...(error.data ?? {}) } };
			// A step inside the tool needed a scope the call's own didn't cover: the same step-up
			const scope = error.code === 'insufficient_scope' ? error.data?.scope : undefined;
			if (typeof scope !== 'string') return { result: toolResult(structured, { isError: true }) };
			const challenge = insufficientScopeChallenge(env, principal.scopes, [scope]);
			return { status: 403, headers: { 'WWW-Authenticate': challenge }, result: toolResult(structured, { isError: true, meta: { 'mcp/www_authenticate': [challenge] } }) };
		}
		if (error instanceof ExchangeError) {
			if (error.kind === 'denied') return { status: 401, headers: { 'WWW-Authenticate': unauthorizedChallenge(env, 'invalid_token') }, result: toolResult({ error: { code: 'unauthorized', message: brandText(copy('connect_again', lang), brandOfEnv(env), lang) } }, { isError: true }) };
			return { result: toolResult({ error: { code: 'service_unavailable', message: apiErrorMessage('service_unavailable', 503, lang), action: 'retry', retryAfter: 5 } }, { isError: true }) };
		}
		if (isApiClientError(error)) {
			const err = { code: error.code, message: error.message, action: error.action, status: error.status, ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}), ...(error.reference ? { reference: error.reference } : {}), ...(error.feature ? { feature: error.feature } : {}) };
			const scopeChallenge = error.status === 403 && error.code === 'insufficient_scope' ? insufficientScopeChallenge(env, principal.scopes, [needed]) : null;
			return { result: toolResult({ error: err }, { isError: true, ...(scopeChallenge ? { meta: { 'mcp/www_authenticate': [scopeChallenge] } } : {}) }) };
		}
		throw error;
	}
}

function withModern(result: Record<string, unknown>, era: Era, brand: Brand, extra: Record<string, unknown> = {}): Record<string, unknown> {
	if (!era.modern) return result;
	const resultType = result.resultType ?? 'complete';
	return { ...result, ...extra, resultType, _meta: { ...((result._meta as Record<string, unknown>) ?? {}), [META_SERVER_INFO]: serverInfo(brand) } };
}

export async function handleMcp(request: Request, env: Env, deps: HandlerDeps = {}): Promise<Response> {
	const cors = corsHeaders(request, env);
	const origin = request.headers.get('Origin');
	// Browsers must come from an allowed origin (DNS rebinding); servers send none
	if (origin && !cors['Access-Control-Allow-Origin']) return json({ error: 'origin_not_allowed' }, 403);
	if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
	if (request.method === 'GET') return json(rpcError(null, RPC.INVALID_REQUEST, 'This server sends no stream: use POST'), 405, { ...cors, Allow: 'POST, DELETE' });
	if (request.method !== 'POST' && request.method !== 'DELETE') return json(rpcError(null, RPC.INVALID_REQUEST, 'Method not allowed'), 405, { ...cors, Allow: 'POST, DELETE' });

	const auth = await checkToken(request, env, deps.now?.());
	if (!auth.ok) {
		const challenge = unauthorizedChallenge(env, auth.reason === 'missing' ? undefined : 'invalid_token');
		return json({ error: auth.reason === 'missing' ? 'unauthorized' : 'invalid_token' }, 401, { ...cors, 'WWW-Authenticate': challenge });
	}
	const principal = auth.principal;
	const owner = { sub: principal.userId, clientId: principal.clientId };

	if (request.method === 'DELETE') {
		const id = request.headers.get('Mcp-Session-Id');
		if (!id) return json(rpcError(null, RPC.INVALID_REQUEST, 'No session to end'), 405, { ...cors, Allow: 'POST' });
		return (await deleteSession(env, id, owner)) ? new Response(null, { status: 204, headers: cors }) : json(rpcError(null, RPC.INVALID_REQUEST, 'Unknown session'), 404, cors);
	}

	const length = Number(request.headers.get('content-length'));
	if (Number.isFinite(length) && length > MAX_BODY_BYTES) return json(rpcError(null, RPC.INVALID_REQUEST, 'Request too large'), 413, cors);
	let body: unknown;
	try {
		const text = await request.text();
		if (text.length > MAX_BODY_BYTES) return json(rpcError(null, RPC.INVALID_REQUEST, 'Request too large'), 413, cors);
		body = JSON.parse(text);
	} catch {
		return json(rpcError(null, RPC.PARSE_ERROR, 'Parse error'), 400, cors);
	}
	if (!isRequestShape(body)) return json(rpcError(null, RPC.INVALID_REQUEST, Array.isArray(body) ? 'Batches are not supported' : 'Invalid request'), 400, cors);
	const rpc = body;

	const check = detectEra(request, rpc);
	if (!check.ok) return json(rpcError(rpc.id, check.code, check.message, check.data), check.status, cors);
	const era = check.era;
	if (era.modern && !headersMatch(request, rpc)) return json(rpcError(rpc.id, RPC.HEADER_MISMATCH, 'Mcp-Method or Mcp-Name does not match the request'), 400, cors);

	// 2025-11-25 sessions: only the person and app that opened one may use it (2026-07-28 ignores the header)
	const sessionId = era.modern ? null : request.headers.get('Mcp-Session-Id');
	if (sessionId) {
		const found = await loadSession(env, sessionId, owner, deps.now?.());
		if (!found.ok) return json(rpcError(rpc.id, RPC.INVALID_REQUEST, found.reason === 'mismatch' ? 'Session belongs to another sign-in' : 'Unknown session'), found.reason === 'mismatch' ? 403 : 404, cors);
	}

	if (isNotification(rpc)) return new Response(null, { status: 202, headers: cors });

	const lang = langOf(request, principal);
	const brand = brandOfEnv(env);
	const respond = (payload: Record<string, unknown>, status = 200, headers: Record<string, string> = {}) => json(payload, status, { ...cors, ...headers });
	const notFound = () => respond(rpcError(rpc.id, RPC.METHOD_NOT_FOUND, `Method not found: ${rpc.method.slice(0, 60)}`), era.modern ? 404 : 200);

	switch (rpc.method) {
		case 'initialize': {
			if (era.modern) return notFound();
			const requested = typeof rpc.params?.protocolVersion === 'string' ? rpc.params.protocolVersion : '';
			const version = (LEGACY_VERSIONS as readonly string[]).includes(requested) ? requested : LEGACY_VERSIONS[0];
			const caps = rpc.params?.capabilities && typeof rpc.params.capabilities === 'object' ? (rpc.params.capabilities as Record<string, unknown>) : {};
			const id = await createSession(env, { ...owner, protocolVersion: version, clientCapabilities: caps }, deps.now?.()).catch((error) => {
				logger.warn('[MCP] Could not open a session; carrying on without one', { error: String(error) });
				return null;
			});
			return respond(
				rpcResult(rpc.id, { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: serverInfo(brand), instructions: brandText(INSTRUCTIONS[lang], brand, lang) }),
				200,
				id ? { 'Mcp-Session-Id': id } : {},
			);
		}
		case 'server/discover':
			if (!era.modern) return notFound();
			return respond(
				rpcResult(
					rpc.id,
					withModern({ supportedVersions: SUPPORTED_VERSIONS, capabilities: { tools: {} }, instructions: brandText(INSTRUCTIONS[lang], brand, lang) }, era, brand, { ttlMs: 0, cacheScope: 'private' }),
				),
			);
		case 'ping':
			if (era.modern) return notFound();
			return respond(rpcResult(rpc.id, {}));
		case 'tools/list': {
			const tools = [...registryOf(deps).values()].filter((t) => isVisible(t, principal)).map((t) => describeTool(t, lang, brand));
			// Per caller and language: never shared, never cached (§5.3)
			return respond(rpcResult(rpc.id, withModern({ tools }, era, brand, { ttlMs: 0, cacheScope: 'private' })));
		}
		case 'tools/call': {
			const outcome = await callTool(rpc, era, principal, lang, env, deps);
			if ('error' in outcome) return respond(rpcError(rpc.id, outcome.error.code, outcome.error.message));
			return respond(rpcResult(rpc.id, withModern(outcome.result, era, brand)), outcome.status ?? 200, outcome.headers ?? {});
		}
		default:
			return notFound();
	}
}
