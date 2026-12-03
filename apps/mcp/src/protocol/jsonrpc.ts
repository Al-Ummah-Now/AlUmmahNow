/**
 * JSON-RPC 2.0 shapes and the MCP error codes this server answers with.
 */

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
	jsonrpc: '2.0';
	id?: JsonRpcId | null;
	method: string;
	params?: Record<string, unknown>;
}

export const RPC = Object.freeze({
	PARSE_ERROR: -32700,
	INVALID_REQUEST: -32600,
	METHOD_NOT_FOUND: -32601,
	INVALID_PARAMS: -32602,
	INTERNAL_ERROR: -32603,
	/** 2026-07-28: a required header is missing or does not match the body */
	HEADER_MISMATCH: -32020,
	/** 2026-07-28: the request needs a client capability it did not declare */
	MISSING_CLIENT_CAPABILITY: -32021,
	/** 2026-07-28: the protocol version is not one this server speaks */
	UNSUPPORTED_PROTOCOL_VERSION: -32022,
});

export function isRequestShape(body: unknown): body is JsonRpcRequest {
	if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
	const b = body as Record<string, unknown>;
	if (b.jsonrpc !== '2.0' || typeof b.method !== 'string' || !b.method) return false;
	if ('id' in b && b.id !== null && typeof b.id !== 'string' && typeof b.id !== 'number') return false;
	if ('params' in b && b.params !== undefined && (typeof b.params !== 'object' || b.params === null || Array.isArray(b.params))) return false;
	return true;
}

/** A notification has no id; it gets 202 and no body. */
export function isNotification(req: JsonRpcRequest): boolean {
	return !('id' in req) || req.id === undefined;
}

export function rpcResult(id: JsonRpcId | null | undefined, result: Record<string, unknown>): Record<string, unknown> {
	return { jsonrpc: '2.0', id: id ?? null, result };
}

export function rpcError(id: JsonRpcId | null | undefined, code: number, message: string, data?: unknown): Record<string, unknown> {
	return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

/** `Mcp-Name: =?base64?...?=` carries a non-ASCII value (2026-07-28 Streamable HTTP). */
export function decodeHeaderValue(value: string | null): string | null {
	if (value === null) return null;
	const m = /^=\?base64\?(.*)\?=$/.exec(value);
	if (!m) return value;
	try {
		const binary = atob(m[1]);
		return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
	} catch {
		return null;
	}
}
