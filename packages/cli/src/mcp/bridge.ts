/**
 * `aun mcp`: a stdio MCP server for agents on this computer (wiki AUN-AGENTS §4.4). Each line on
 * stdin is a JSON-RPC message; requests go to the agent connector over Streamable HTTP with the
 * profile's own `aun:<profile>:mcp` sign-in (refreshed in this process, never written to stdout),
 * and the answers go back on stdout, one per line.
 *
 * Tool sources (AGT-D14): besides the remote `aun_*` tools, a local source (desktop Studio over a
 * same-user channel, AUN-AGENTS-LOCAL §3.2) can add its own tools to `tools/list`, answer their
 * `tools/call` itself, and hide the remote tools it replaces while it is reachable (AGT-D18).
 */
import type { Io } from '../io';

export interface McpTool {
	name: string;
	[key: string]: unknown;
}

/** A source of tools served next to the remote ones. */
export interface LocalToolSource {
	readonly name: string;
	/** Its tools now, or null when it is not reachable (then it adds nothing and hides nothing) */
	tools(): Promise<McpTool[] | null>;
	/** A tools/call result (MCP CallToolResult) */
	call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
	/** Remote tools it stands in for while reachable */
	replaces?(remoteTool: string): boolean;
}

interface JsonRpc {
	jsonrpc: '2.0';
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: { code: number; message: string; data?: unknown };
}

export interface BridgeOptions {
	url: string;
	token(): Promise<string>;
	lang: string;
	client: string;
	sources?: readonly LocalToolSource[];
}

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
/** JSON-RPC errors the bridge answers itself */
const ERR = { PARSE: -32700, INVALID: -32600, UPSTREAM: -32603, AUTH: -32001 } as const;

/** Header values are ASCII: anything else goes as =?base64?…?= (apps/mcp decodeHeaderValue). */
export function headerValue(value: string): string {
	return /^[\x20-\x7e]*$/.test(value) ? value : `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/** The JSON-RPC messages in a response body: JSON, or the `data:` events of an SSE stream. */
export async function messagesOf(res: Response): Promise<JsonRpc[]> {
	const type = (res.headers.get('content-type') ?? '').toLowerCase();
	const text = await res.text();
	if (!text.trim()) return [];
	if (type.includes('text/event-stream')) {
		const out: JsonRpc[] = [];
		for (const event of text.split(/\r?\n\r?\n/)) {
			const data = event
				.split(/\r?\n/)
				.filter((l) => l.startsWith('data:'))
				.map((l) => l.slice(5).trimStart())
				.join('\n');
			if (data) out.push(JSON.parse(data) as JsonRpc);
		}
		return out;
	}
	const parsed = JSON.parse(text) as JsonRpc | JsonRpc[];
	return Array.isArray(parsed) ? parsed : [parsed];
}

export class Bridge {
	private sessionId: string | null = null;
	private protocolVersion: string | null = null;
	private readonly sources: readonly LocalToolSource[];

	constructor(
		private readonly io: Io,
		private readonly options: BridgeOptions,
	) {
		this.sources = options.sources ?? [];
	}

	private send(message: JsonRpc): void {
		this.io.out(JSON.stringify(message));
	}

	private fail(id: JsonRpc['id'], code: number, message: string): void {
		if (id === undefined) return;
		this.send({ jsonrpc: '2.0', id, error: { code, message } });
	}

	/** One request or notification to the connector; its answers, if any. */
	private async forward(message: JsonRpc): Promise<JsonRpc[]> {
		const metaVersion = (message.params?._meta as Record<string, unknown> | undefined)?.[META_VERSION];
		const version = typeof metaVersion === 'string' ? metaVersion : message.method === 'initialize' ? null : this.protocolVersion;
		const headers: Record<string, string> = {
			Authorization: `Bearer ${await this.options.token()}`,
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			'X-App-Locale': this.options.lang,
			'X-AUN-Client': this.options.client,
			...(message.method ? { 'Mcp-Method': message.method } : {}),
			...(message.method === 'tools/call' && typeof message.params?.name === 'string' ? { 'Mcp-Name': headerValue(message.params.name) } : {}),
			...(version ? { 'MCP-Protocol-Version': version } : {}),
			...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
		};
		const res = await this.io.fetch(this.options.url, { method: 'POST', headers, body: JSON.stringify(message) });
		const session = res.headers.get('Mcp-Session-Id');
		if (session) this.sessionId = session;
		if (res.status === 202) return [];
		if (res.status === 401) throw Object.assign(new Error('unauthorized'), { status: 401 });
		const messages = await messagesOf(res).catch(() => null);
		if (!messages) throw Object.assign(new Error(`connector answered ${res.status}`), { status: res.status });
		if (message.method === 'initialize') {
			const v = messages.find((m) => m.id === message.id)?.result?.protocolVersion;
			if (typeof v === 'string') this.protocolVersion = v;
		}
		return messages;
	}

	private async reachable(): Promise<{ source: LocalToolSource; tools: McpTool[] }[]> {
		const out: { source: LocalToolSource; tools: McpTool[] }[] = [];
		for (const source of this.sources) {
			const tools = await source.tools().catch(() => null);
			if (tools) out.push({ source, tools });
		}
		return out;
	}

	async handle(line: string): Promise<void> {
		let message: JsonRpc;
		try {
			message = JSON.parse(line) as JsonRpc;
		} catch {
			this.fail(null, ERR.PARSE, 'Parse error');
			return;
		}
		if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
			this.fail(null, ERR.INVALID, 'Invalid request');
			return;
		}
		// Answers to server requests: the connector sends none (no server push)
		if (!message.method) return;

		try {
			if (message.method === 'tools/call' && typeof message.params?.name === 'string') {
				const name = message.params.name;
				for (const { source, tools } of await this.reachable()) {
					if (tools.some((t) => t.name === name)) {
						const args = (message.params.arguments ?? {}) as Record<string, unknown>;
						this.send({ jsonrpc: '2.0', id: message.id, result: await source.call(name, args) });
						return;
					}
				}
			}
			const answers = await this.forward(message);
			if (message.method === 'tools/list') {
				const local = await this.reachable();
				if (local.length) {
					for (const answer of answers) {
						const remote = answer.result?.tools;
						if (answer.id !== message.id || !Array.isArray(remote)) continue;
						const kept = (remote as McpTool[]).filter((t) => !local.some(({ source }) => source.replaces?.(t.name)));
						answer.result!.tools = [...local.flatMap((l) => l.tools), ...kept];
					}
				}
			}
			for (const answer of answers) this.send(answer);
		} catch (error) {
			const status = (error as { status?: number }).status;
			this.io.debug(`aun mcp: ${message.method} failed (${status ?? 'network'})`);
			this.fail(message.id, status === 401 ? ERR.AUTH : ERR.UPSTREAM, status === 401 ? 'Sign-in ended: run aun auth login --mcp' : 'The agent connector could not be reached');
		}
	}

	/** Serves until stdin closes. Requests run concurrently; each answer is written whole. */
	async serve(lines: AsyncIterable<string>): Promise<void> {
		const pending = new Set<Promise<void>>();
		for await (const line of lines) {
			if (!line.trim()) continue;
			const p = this.handle(line).finally(() => pending.delete(p));
			pending.add(p);
		}
		await Promise.all(pending);
		if (this.sessionId) {
			// End a 2025-11-25 session the connector opened
			await this.io
				.fetch(this.options.url, { method: 'DELETE', headers: { Authorization: `Bearer ${await this.options.token()}`, 'Mcp-Session-Id': this.sessionId } })
				.catch(() => undefined);
		}
	}
}
