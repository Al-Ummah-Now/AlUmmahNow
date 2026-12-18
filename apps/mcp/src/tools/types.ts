/**
 * What a tool is (wiki AUN-AGENTS §5.2): a name of at most 64 characters, bilingual title and
 * description, the scopes it lists under, behaviour hints, an input schema (zod, published as JSON
 * Schema), the videos API operations it may call, and the code that runs it.
 */
import type { ApiClient, ClientOperationId } from '@al-ummah/api-client';
import type { z } from 'zod';
import type { Principal } from '../auth/token';

export type Lang = 'en' | 'ar';
export interface Localized {
	en: string;
	ar: string;
}

export interface ToolAnnotations {
	readOnlyHint: boolean;
	destructiveHint: boolean;
	idempotentHint: boolean;
	openWorldHint: boolean;
}

/** A channel the caller can act as (GET /api/channels/access). */
export interface AccessChannel {
	id: string;
	name: string;
	handle?: string;
	role: string;
}

export interface ToolContext {
	principal: Principal;
	lang: Lang;
	/** The videos API as this person through this app (exchanged token, created on first use) */
	api(): Promise<ApiClient>;
	/**
	 * The channel to act as: `requested` when given; else the only channel the person can act as;
	 * else the person picks one (MRTR form) or, without form elicitation, the call fails listing them.
	 * Null when the person has no channel or the token cannot list channels (the API's own default).
	 */
	channel(requested: string | undefined): Promise<AccessChannel | null>;
	/** Asks the person to confirm; returns when they did, throws Cancelled when they did not. */
	confirm(key: string, message: string): Promise<void>;
	/**
	 * Sends the person to another site's sign-in through the one-use /connect relay (connect.ts).
	 * `start` makes the authorize link and runs once: a client that takes URL elicitation is asked
	 * to open the relay (MRTR) and, once it has, the call comes back with `{ opened: true }`; any
	 * other client gets `{ url }` to show the person. Throws Cancelled when they decline.
	 */
	openLink(key: string, label: string, message: string, start: () => Promise<string>): Promise<{ url: string } | { opened: true }>;
}

export interface ToolOutput {
	/** structuredContent (also sent as JSON text) */
	structured: Record<string, unknown>;
	/** A short line for hosts that show text only; the JSON follows it */
	summary?: string;
}

export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
	name: string;
	title: Localized;
	description: Localized;
	/** Listed when the token has any of these (aun_whoami: always) */
	scopes: readonly string[];
	alwaysListed?: boolean;
	annotations: ToolAnnotations;
	input: S;
	/** The scope this call needs (default: the first of `scopes`) */
	scopeFor?(args: z.output<S>): string;
	/** Every videos API operation `run` may call (checked against the agent route map in tests) */
	operations: readonly ClientOperationId[];
	/** Tool-level `_meta` (e.g. `openai/profile`) */
	meta?: Record<string, unknown>;
	run(args: z.output<S>, ctx: ToolContext): Promise<ToolOutput>;
}

/** Thrown by a tool for a refusal the model should read (isError result, no stack). */
export class ToolError extends Error {
	readonly code: string;
	readonly data?: Record<string, unknown>;
	constructor(code: string, message: string, data?: Record<string, unknown>) {
		super(message);
		this.name = 'ToolError';
		this.code = code;
		this.data = data;
	}
}

/** The person declined or cancelled a confirmation: nothing was changed. */
export class Cancelled extends Error {
	constructor() {
		super('cancelled');
		this.name = 'Cancelled';
	}
}

/** A question for the person (MRTR elicitation form). */
export interface InputRequest {
	method: 'elicitation/create';
	params: { mode: 'form'; message: string; requestedSchema: Record<string, unknown> } | { mode: 'url'; message: string; url: string; elicitationId: string };
}

/** Thrown when the call needs an answer first (becomes `resultType: "input_required"`). */
export class InputRequired extends Error {
	readonly key: string;
	readonly request: InputRequest;
	constructor(key: string, request: InputRequest) {
		super('input_required');
		this.name = 'InputRequired';
		this.key = key;
		this.request = request;
	}
}

/** Thrown when a confirmation must go through a confirm_token (no form elicitation). */
export class ConfirmationNeeded extends Error {
	readonly message: string;
	constructor(message: string) {
		super(message);
		this.name = 'ConfirmationNeeded';
		this.message = message;
	}
}

/** The tool definition with its input type checked. */
export function defineTool<S extends z.ZodObject>(def: ToolDef<S>): ToolDef<S> {
	return def;
}
