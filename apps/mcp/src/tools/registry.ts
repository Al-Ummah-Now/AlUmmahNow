/**
 * The tools this server offers, from tool providers (AGT-D14): the remote provider holds the
 * Studio tools of groups A–E; another provider (the `aun` CLI's local Desktop Studio tools, wiki
 * AUN-AGENTS-LOCAL) plugs in the same way without touching the transport.
 *
 * `tools/list` shows a tool when the token has any of its scopes (aun_whoami always, so a caller
 * can see what it is missing), in a fixed order, localized to the caller's language.
 */
import { brandText, type Brand } from '@al-ummah/tenancy';
import { z } from 'zod';
import { RESOURCE_SCOPES, type Principal } from '../auth/token';
import { COLLABORATION_TOOLS } from './collaborations';
import { GROUP_A } from './group-a';
import { GROUP_B } from './group-b';
import { GROUP_C } from './group-c';
import { GROUP_D } from './group-d';
import { GROUP_E1 } from './group-e1';
import { GROUP_E2 } from './group-e2';
import type { Lang, ToolDef } from './types';

export interface ToolProvider {
	/** e.g. `remote`, `desktop-studio` */
	readonly name: string;
	tools(): readonly ToolDef[];
}

export const REMOTE_TOOLS: ToolProvider = Object.freeze({
	name: 'remote',
	tools: () => [...GROUP_A, ...GROUP_B, ...GROUP_C, ...COLLABORATION_TOOLS, ...GROUP_D, ...GROUP_E1, ...GROUP_E2] as unknown as readonly ToolDef[],
});

const NAME = /^[a-z][a-z0-9_]{0,63}$/;

export type Registry = ReadonlyMap<string, ToolDef>;

export function buildRegistry(providers: readonly ToolProvider[] = [REMOTE_TOOLS]): Registry {
	const out = new Map<string, ToolDef>();
	for (const provider of providers) {
		for (const tool of provider.tools()) {
			if (!NAME.test(tool.name)) throw new Error(`Tool name "${tool.name}" (${provider.name}) must be lowercase snake_case, at most 64 characters`);
			if (out.has(tool.name)) throw new Error(`Tool "${tool.name}" is offered by two providers`);
			for (const scope of tool.scopes) if (!RESOURCE_SCOPES.includes(scope)) throw new Error(`Tool "${tool.name}" names unknown scope ${scope}`);
			out.set(tool.name, tool);
		}
	}
	return out;
}

export function isVisible(tool: ToolDef, principal: Pick<Principal, 'scopes'>): boolean {
	return tool.alwaysListed === true || tool.scopes.some((s) => principal.scopes.has(s));
}

// tenant-safe: the tools are code
const schemaCache = new WeakMap<ToolDef, Record<string, unknown>>();

/** The tool's input as JSON Schema 2020-12 (what callers send, defaults optional). */
export function inputSchemaOf(tool: ToolDef): Record<string, unknown> {
	const hit = schemaCache.get(tool);
	if (hit) return hit;
	const schema = z.toJSONSchema(tool.input, { io: 'input', target: 'draft-2020-12' }) as Record<string, unknown>;
	delete schema.$schema;
	schemaCache.set(tool, schema);
	return schema;
}

/** The MCP Tool object (tools/list), localized. */
export function describeTool(tool: ToolDef, lang: Lang, brand: Brand): Record<string, unknown> {
	const securitySchemes = [{ type: 'oauth2', scopes: [...tool.scopes] }];
	return {
		name: tool.name,
		title: tool.title[lang],
		description: brandText(tool.description[lang], brand, lang),
		inputSchema: inputSchemaOf(tool),
		annotations: { title: tool.title[lang], ...tool.annotations },
		securitySchemes,
		_meta: { securitySchemes, ...(tool.meta ?? {}) },
	};
}
