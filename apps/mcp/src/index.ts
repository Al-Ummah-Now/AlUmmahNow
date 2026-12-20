/**
 * al-ummah-now-mcp: the remote MCP server for agents (wiki AUN-AGENTS), on
 * mcp[.qa|.stage].alummahnow.net.
 *
 *   POST /mcp                                     Streamable HTTP (2026-07-28 + 2025-11-25), protocol/handler.ts
 *   GET|DELETE /mcp                               405 / end a 2025-11-25 session
 *   GET /.well-known/oauth-protected-resource/mcp Protected Resource Metadata (RFC 9728), also at the root path
 *   GET|POST /connect                             one-use relay to another site's sign-in (connect.ts)
 *   GET /connect/callback                         Auth's answer to the relay's sign-in check
 *   GET /connect/notice                           a relay notice in the other language (its language button)
 *   GET /health                                   liveness for the status page
 *
 * Tools act with the person's own access: their MCP-audience token is exchanged at Auth for a
 * videos API token (RFC 8693) and every call goes through api-videos' agent gate.
 */
import { withLogging } from '@al-ummah/logger';
import { withTenancy } from '@al-ummah/tenancy/worker';
import { withErrorReporting } from '@al-ummah/shared-types';
import { protectedResourceMetadata } from './auth/challenge';
import { CALLBACK_PATH, NOTICE_PATH, handleConnect } from './connect';
import { SERVER_VERSION, type Env } from './env';
import { handleMcp, type HandlerDeps } from './protocol/handler';
import { ownHostsOfEnv } from '@al-ummah/tenancy';

const WELL_KNOWN = '/.well-known/oauth-protected-resource';

function metadataResponse(env: Env): Response {
	return new Response(JSON.stringify(protectedResourceMetadata(env)), {
		status: 200,
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control': 'public, max-age=300',
			// Any browser-based client may read the metadata (no credentials involved)
			'Access-Control-Allow-Origin': '*',
		},
	});
}

export async function route(request: Request, env: Env, deps: HandlerDeps = {}): Promise<Response> {
	const url = new URL(request.url);
	const resourcePath = new URL(env.MCP_RESOURCE).pathname;
	if (url.pathname === `${WELL_KNOWN}${resourcePath}` || url.pathname === WELL_KNOWN) {
		if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'MCP-Protocol-Version' } });
		if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
		return metadataResponse(env);
	}
	if (url.pathname === resourcePath || url.pathname === `${resourcePath}/`) return handleMcp(request, env, deps);
	if (url.pathname === '/connect' || url.pathname === CALLBACK_PATH || url.pathname === NOTICE_PATH) return handleConnect(request, env, deps);
	if (url.pathname === '/health') return Response.json({ ok: true, version: SERVER_VERSION }, { headers: { 'Cache-Control': 'no-store' } });
	return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex' } });
}

const fetchHandler = withErrorReporting<Env, ExecutionContext>('mcp', (request, env) => route(request, env), ownHostsOfEnv);

export default withTenancy(withLogging({ fetch: fetchHandler }));
