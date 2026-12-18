/**
 * The typed api-videos client shared by apps/mcp and packages/cli (wiki AUN-AGENTS §3.1), so
 * both call the same endpoints with the same types and read errors the same way.
 *
 * Operations come from the generated contract (generated/operations.ts, from
 * apps/api-videos/openapi/v1.json); a few routes outside that contract are typed here
 * (EXTRA_OPERATIONS). Every error answer becomes an ApiClientError carrying the API's code and
 * its localized message (shared-types api-error.ts); the message falls back to the shared
 * catalogue in the caller's language when the body has none.
 */
import {
	apiErrorMessage,
	CLIENT_HEADER,
	parseApiError,
	type ApiErrorAction,
	type ApiErrorLang,
	type FeatureKey,
	type SiteSettings,
	type SiteSettingsUpdate,
	type SitePage,
	type SitePageSummary,
	type SitePageUpdate,
	type SocialAccountView,
	type SocialDeliveryView,
	type SocialLanguage,
	type SocialNetwork,
	type SocialTemplate,
	type SocialWebhookEvent,
	type SocialWebhookView,
	type UserFeaturesResponse,
} from '@al-ummah/shared-types';
import { OPERATIONS, type HttpMethod, type Operations } from './generated/operations.ts';

/** Routes outside the OpenAPI contract that agents use (typed from shared-types). */
export const EXTRA_OPERATIONS = {
	get_MyFeatures: { method: 'GET', path: '/api/v1/me/features' },
	// Social auto-post (api-videos routers/social.router.ts, wiki AUN-SOCIAL)
	get_SocialOverview: { method: 'GET', path: '/api/v1/social/channel/{channelId}' },
	post_SocialConnect: { method: 'POST', path: '/api/v1/social/channel/{channelId}/connect' },
	get_SocialTelegramPending: { method: 'GET', path: '/api/v1/social/channel/{channelId}/telegram/{code}' },
	patch_SocialAccount: { method: 'PATCH', path: '/api/v1/social/channel/{channelId}/accounts/{accountId}' },
	delete_SocialAccount: { method: 'DELETE', path: '/api/v1/social/channel/{channelId}/accounts/{accountId}' },
	put_SocialTemplates: { method: 'PUT', path: '/api/v1/social/channel/{channelId}/templates' },
	get_SocialDeliveries: { method: 'GET', path: '/api/v1/social/channel/{channelId}/deliveries' },
	post_SocialDeliveryRetry: { method: 'POST', path: '/api/v1/social/channel/{channelId}/deliveries/{id}/retry' },
	post_SocialWebhookCreate: { method: 'POST', path: '/api/v1/social/channel/{channelId}/webhooks' },
	patch_SocialWebhook: { method: 'PATCH', path: '/api/v1/social/channel/{channelId}/webhooks/{id}' },
	delete_SocialWebhook: { method: 'DELETE', path: '/api/v1/social/channel/{channelId}/webhooks/{id}' },
	post_SocialWebhookTest: { method: 'POST', path: '/api/v1/social/channel/{channelId}/webhooks/{id}/test' },
	post_SocialWebhookSecret: { method: 'POST', path: '/api/v1/social/channel/{channelId}/webhooks/{id}/secret' },
	get_SocialWebhookDeliveries: { method: 'GET', path: '/api/v1/social/channel/{channelId}/webhooks/{id}/deliveries' },
	get_SocialShareKit: { method: 'GET', path: '/api/v1/social/channel/{channelId}/share-kit/{videoId}' },
	// Scholar sites (api-videos routers/sites.router.ts, wiki AUN-SCHOLAR-SITES)
	get_SiteGet: { method: 'GET', path: '/api/v1/sites/channel/{channelId}' },
	put_SiteUpdate: { method: 'PUT', path: '/api/v1/sites/channel/{channelId}' },
	post_SitePreview: { method: 'POST', path: '/api/v1/sites/channel/{channelId}/preview' },
	get_SitePages: { method: 'GET', path: '/api/v1/sites/channel/{channelId}/pages' },
	post_SitePageCreate: { method: 'POST', path: '/api/v1/sites/channel/{channelId}/pages' },
	get_SitePage: { method: 'GET', path: '/api/v1/sites/channel/{channelId}/pages/{pageId}' },
	put_SitePage: { method: 'PUT', path: '/api/v1/sites/channel/{channelId}/pages/{pageId}' },
	post_SitePageRestore: { method: 'POST', path: '/api/v1/sites/channel/{channelId}/pages/{pageId}/restore' },
	delete_SitePage: { method: 'DELETE', path: '/api/v1/sites/channel/{channelId}/pages/{pageId}' },
} as const satisfies Record<string, { method: HttpMethod; path: string }>;

export interface ExtraOperations {
	/** GET /api/v1/me/features — which features this caller sees (lib/features). */
	get_MyFeatures: {
		path: never;
		query: { channelId?: string };
		headers: never;
		body: never;
		response: UserFeaturesResponse;
	};
	get_SocialOverview: Op<{ channelId: string }, never, never, Record<string, unknown> & { accounts: SocialAccountView[]; templates?: SocialTemplate[]; webhooks?: SocialWebhookView[] }>;
	post_SocialConnect: Op<
		{ channelId: string },
		never,
		{ network: SocialNetwork; language?: SocialLanguage; returnLang?: SocialLanguage; handle?: string; instance?: string },
		{ kind: 'redirect'; authorizeUrl: string } | { kind: 'telegram'; code: string; botUsername: string; expiresAt: string }
	>;
	get_SocialTelegramPending: Op<{ channelId: string; code: string }, never, never, { pending: boolean }>;
	patch_SocialAccount: Op<{ channelId: string; accountId: string }, never, { language?: SocialLanguage; rules?: Record<string, unknown>[] }, { account: SocialAccountView }>;
	delete_SocialAccount: Op<{ channelId: string; accountId: string }, never, never, { ok: boolean }>;
	put_SocialTemplates: Op<{ channelId: string }, never, { templates: SocialTemplate[] }, { templates: SocialTemplate[] }>;
	get_SocialDeliveries: Op<{ channelId: string }, never, never, { deliveries: SocialDeliveryView[] }>;
	post_SocialDeliveryRetry: Op<{ channelId: string; id: string }, never, { format?: 'video' | 'link' }, { ok: boolean }>;
	post_SocialWebhookCreate: Op<{ channelId: string }, never, { url: string; events: SocialWebhookEvent[] }, { webhook: SocialWebhookView; secret: string }>;
	patch_SocialWebhook: Op<{ channelId: string; id: string }, never, { enabled?: boolean; events?: SocialWebhookEvent[] }, { webhook: SocialWebhookView }>;
	delete_SocialWebhook: Op<{ channelId: string; id: string }, never, never, { ok: boolean }>;
	post_SocialWebhookTest: Op<{ channelId: string; id: string }, never, never, { deliveryId: string }>;
	post_SocialWebhookSecret: Op<{ channelId: string; id: string }, never, never, { secret: string }>;
	get_SocialWebhookDeliveries: Op<{ channelId: string; id: string }, never, never, { deliveries: Record<string, unknown>[] }>;
	get_SocialShareKit: Op<{ channelId: string; videoId: string }, { clip?: string }, never, Record<string, unknown>>;
	get_SiteGet: Op<{ channelId: string }, never, never, { site: SiteSettings; etag: string; themes: Record<string, unknown>[] }>;
	put_SiteUpdate: Op<{ channelId: string }, never, SiteSettingsUpdate, { site: SiteSettings; etag: string }, { 'If-Match': string }>;
	post_SitePreview: Op<{ channelId: string }, never, SiteSettingsUpdate, { token: string; expiresAt: string; url: string }>;
	get_SitePages: Op<{ channelId: string }, never, never, { pages: SitePageSummary[]; limit: number }>;
	post_SitePageCreate: Op<{ channelId: string }, never, SitePageUpdate & { slug: string; title: SitePageUpdate['title'] }, { page: SitePage; etag: string }>;
	get_SitePage: Op<{ channelId: string; pageId: string }, never, never, { page: SitePage; etag: string }>;
	put_SitePage: Op<{ channelId: string; pageId: string }, never, SitePageUpdate, { page: SitePage; etag: string }, { 'If-Match': string }>;
	post_SitePageRestore: Op<{ channelId: string; pageId: string }, never, { index: number }, { page: SitePage; etag: string }>;
	delete_SitePage: Op<{ channelId: string; pageId: string }, never, never, { pages: SitePageSummary[] }>;
}

/** One extra operation's parts (never: the part is absent). */
interface Op<P, Q, B, R, H = never> {
	path: P;
	query: Q;
	headers: H;
	body: B;
	response: R;
}

export type AllOperations = Operations & ExtraOperations;
export type ClientOperationId = keyof AllOperations;

const ALL_OPERATIONS: Record<string, { method: HttpMethod; path: string }> = { ...OPERATIONS, ...EXTRA_OPERATIONS };

type QueryValue = string | number | boolean | null | undefined | readonly (string | number | boolean)[];

/** What a call takes: the parts the operation has, and the client-wide extras. */
export type CallArgs<K extends ClientOperationId> = ([AllOperations[K]['path']] extends [never] ? { path?: undefined } : { path: AllOperations[K]['path'] }) &
	([AllOperations[K]['query']] extends [never] ? { query?: Record<string, QueryValue> } : { query?: AllOperations[K]['query'] }) &
	([AllOperations[K]['headers']] extends [never] ? { headers?: Record<string, string> } : { headers?: Partial<AllOperations[K]['headers']> & Record<string, string | null | undefined> }) &
	// An undocumented body (multipart uploads the contract does not describe) goes as it is
	([AllOperations[K]['body']] extends [never] ? { body?: FormData | Blob | ArrayBuffer | ReadableStream } : { body: AllOperations[K]['body'] }) & {
		/** Sent as `channelId` (the acting channel, wiki AUN-AGENTS §5.1) */
		channelId?: string;
		/** Sent as `Idempotency-Key` */
		idempotencyKey?: string;
		signal?: AbortSignal;
	};

export interface ApiResponse<T> {
	status: number;
	headers: Headers;
	data: T;
}

export type TokenSource = string | null | undefined | (() => string | null | undefined | Promise<string | null | undefined>);

export interface ApiClientOptions {
	/** e.g. https://videos.api.alummahnow.net; with a service binding any origin works */
	baseUrl: string;
	/** Bearer access token, or a function that returns one per call (refreshing if it must) */
	token?: TokenSource;
	/** `fetch` to use: a service binding's fetch, or a test double */
	fetch?: (request: Request) => Promise<Response>;
	/** Sent as X-App-Locale; error messages come back in this language */
	locale?: ApiErrorLang;
	/** Sent as X-AUN-Client, e.g. `aun-mcp/0.1.0` or `aun-cli/0.1.0` */
	client?: string;
	/** Headers added to every call */
	headers?: Record<string, string>;
}

/** An error answer from api-videos (or a transport failure, status 0). */
export class ApiClientError extends Error {
	readonly status: number;
	readonly code: string;
	readonly action: ApiErrorAction;
	readonly lang: ApiErrorLang;
	readonly retryAfter?: number;
	readonly helpUrl?: string;
	readonly reference?: string;
	readonly feature?: FeatureKey;
	readonly operationId: string;

	constructor(init: {
		status: number;
		code: string;
		message: string;
		action: ApiErrorAction;
		lang: ApiErrorLang;
		operationId: string;
		retryAfter?: number;
		helpUrl?: string;
		reference?: string;
		feature?: FeatureKey;
	}) {
		super(init.message);
		this.name = 'ApiClientError';
		this.status = init.status;
		this.code = init.code;
		this.action = init.action;
		this.lang = init.lang;
		this.operationId = init.operationId;
		this.retryAfter = init.retryAfter;
		this.helpUrl = init.helpUrl;
		this.reference = init.reference;
		this.feature = init.feature;
	}
}

export function isApiClientError(error: unknown): error is ApiClientError {
	return error instanceof ApiClientError;
}

/** `/api/v1/channels/{id}` with `{ id: 'a b' }` → `/api/v1/channels/a%20b`; a missing value throws. */
export function fillPath(template: string, params: Record<string, unknown> | undefined): string {
	return template.replace(/\{([^{}]+)\}/g, (_, name: string) => {
		const value = params?.[name];
		if (value === undefined || value === null || value === '') throw new TypeError(`Missing path parameter "${name}" for ${template}`);
		return encodeURIComponent(String(value));
	});
}

function appendQuery(url: URL, query: Record<string, QueryValue> | undefined): void {
	if (!query) return;
	for (const [name, value] of Object.entries(query)) {
		if (value === undefined || value === null) continue;
		if (Array.isArray(value)) for (const v of value) url.searchParams.append(name, String(v));
		else url.searchParams.set(name, String(value));
	}
}

async function tokenFrom(source: TokenSource): Promise<string | null> {
	const value = typeof source === 'function' ? await source() : source;
	return value ? value : null;
}

function isBodyInit(body: unknown): body is BodyInit {
	return (
		typeof body === 'string' ||
		body instanceof FormData ||
		body instanceof URLSearchParams ||
		body instanceof Blob ||
		body instanceof ArrayBuffer ||
		ArrayBuffer.isView(body) ||
		(typeof ReadableStream !== 'undefined' && body instanceof ReadableStream)
	);
}

async function readBody(response: Response): Promise<unknown> {
	if (response.status === 204 || response.status === 304) return undefined;
	const text = await response.text();
	if (!text) return undefined;
	const type = response.headers.get('content-type') ?? '';
	if (type.includes('json')) {
		try {
			return JSON.parse(text);
		} catch {
			return text;
		}
	}
	return text;
}

export interface ApiClient {
	/** Calls an operation and answers its success body; an error answer throws ApiClientError. */
	call<K extends ClientOperationId>(id: K, ...args: {} extends CallArgs<K> ? [CallArgs<K>?] : [CallArgs<K>]): Promise<AllOperations[K]['response']>;
	/** The same, with the status and headers. */
	request<K extends ClientOperationId>(id: K, ...args: {} extends CallArgs<K> ? [CallArgs<K>?] : [CallArgs<K>]): Promise<ApiResponse<AllOperations[K]['response']>>;
	/** The client's options (read-only copy) */
	readonly options: Readonly<ApiClientOptions>;
}

export function createApiClient(options: ApiClientOptions): ApiClient {
	const doFetch = options.fetch ?? ((request: Request) => fetch(request));
	const lang: ApiErrorLang = options.locale ?? 'en';

	async function request(id: string, args: Record<string, any> = {}): Promise<ApiResponse<any>> {
		const op = ALL_OPERATIONS[id];
		if (!op) throw new TypeError(`Unknown operation ${id}`);
		const url = new URL(fillPath(op.path, args.path), options.baseUrl);
		appendQuery(url, args.query);

		const headers = new Headers(options.headers);
		headers.set('Accept', 'application/json');
		headers.set('X-App-Locale', lang);
		if (options.client) headers.set(CLIENT_HEADER, options.client);
		const token = await tokenFrom(options.token);
		if (token) headers.set('Authorization', `Bearer ${token}`);
		for (const [name, value] of Object.entries((args.headers ?? {}) as Record<string, unknown>)) {
			if (value !== undefined && value !== null) headers.set(name, String(value));
		}
		if (args.channelId) headers.set('channelId', args.channelId);
		if (args.idempotencyKey) headers.set('Idempotency-Key', args.idempotencyKey);

		let body: BodyInit | undefined;
		if (args.body !== undefined && op.method !== 'GET' && op.method !== 'HEAD') {
			if (isBodyInit(args.body)) body = args.body;
			else {
				body = JSON.stringify(args.body);
				headers.set('Content-Type', 'application/json');
			}
		}

		let response: Response;
		try {
			response = await doFetch(new Request(url.toString(), { method: op.method, headers, body, signal: args.signal }));
		} catch (error) {
			if ((error as { name?: string } | null)?.name === 'AbortError') throw error;
			throw new ApiClientError({
				status: 0,
				code: 'network_error',
				// The catalogue's "can't reach the service" text; the code says the answer never came
				message: apiErrorMessage('service_unavailable', 503, lang),
				action: 'retry',
				lang,
				operationId: id,
			});
		}

		const data = await readBody(response);
		if (response.status >= 400) {
			const parsed = parseApiError(response.status, data);
			const retryHeader = Number(response.headers.get('retry-after'));
			throw new ApiClientError({
				status: response.status,
				code: parsed.code,
				message: parsed.message ?? apiErrorMessage(parsed.code, response.status, lang, parsed.feature),
				action: parsed.action,
				lang: parsed.lang ?? lang,
				operationId: id,
				retryAfter: parsed.retryAfter ?? (Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : undefined),
				helpUrl: parsed.helpUrl,
				reference: parsed.reference,
				feature: parsed.feature,
			});
		}
		return { status: response.status, headers: response.headers, data };
	}

	return {
		options: Object.freeze({ ...options }),
		request: request as ApiClient['request'],
		call: (async (id: string, args?: Record<string, any>) => (await request(id, args)).data) as ApiClient['call'],
	};
}
