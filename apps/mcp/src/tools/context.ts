/**
 * A tool call's context (wiki AUN-AGENTS §5.1, §5.4): the videos API as the person, the acting
 * channel, and confirmations.
 *
 * Questions go one of two ways:
 * - MRTR (2026-07-28 with form elicitation and a state key): an `input_required` result asks, the
 *   client calls again with `inputResponses` and the signed `requestState`, and `answers` holds
 *   everything answered so far;
 * - otherwise (2025-11-25, or no form elicitation): a confirmation becomes a `confirm_token` the
 *   model passes back after showing the message, and a channel choice is an error listing the
 *   channels to pass as `channel_id`.
 * Another site's sign-in goes through the /connect relay: a URL elicitation when the client takes
 * one, else the relay link in the result.
 */
import { createApiClient, isApiClientError, type ApiClient } from '@al-ummah/api-client';
import { videosApiToken, type ExchangeDeps } from '../auth/exchange';
import type { Principal } from '../auth/token';
import { createConnectLink } from '../connect';
import { copy } from '../copy';
import { CLIENT_HEADER_VALUE, type Env } from '../env';
import type { InputResponse } from '../protocol/state';
import { Cancelled, ConfirmationNeeded, InputRequired, ToolError, type AccessChannel, type Lang, type ToolContext } from './types';

export interface ContextInput {
	env: Env;
	principal: Principal;
	lang: Lang;
	/** Answers from earlier rounds (verified requestState) and this one (inputResponses) */
	answers: Record<string, InputResponse>;
	/** The client takes MRTR form questions */
	mrtr: boolean;
	/** The client takes MRTR URL elicitation */
	urlMode?: boolean;
	/** A valid confirm_token came with this call */
	confirmed: boolean;
	deps?: ExchangeDeps & { apiFetch?: (request: Request) => Promise<Response> };
}

/** The videos API: its service binding when bound, else its public origin. */
function apiFetcher(env: Env, override?: (request: Request) => Promise<Response>): (request: Request) => Promise<Response> {
	if (override) return override;
	if (env.API_VIDEOS) return (request) => env.API_VIDEOS!.fetch(request);
	return (request) => fetch(request);
}

export function createToolContext(input: ContextInput): ToolContext {
	const { env, principal, lang, answers, mrtr, urlMode, confirmed, deps } = input;
	let client: ApiClient | null = null;
	let channels: Promise<AccessChannel[] | null> | null = null;

	const api = async (): Promise<ApiClient> => {
		if (client) return client;
		client = createApiClient({
			baseUrl: env.VIDEOS_API_RESOURCE,
			token: () => videosApiToken(env, principal, deps),
			fetch: apiFetcher(env, deps?.apiFetch),
			locale: lang,
			client: CLIENT_HEADER_VALUE,
		});
		return client;
	};

	/** The channels this person can act as; null when the token may not list them. */
	const accessChannels = (): Promise<AccessChannel[] | null> => {
		channels ??= (async () => {
			if (!principal.scopes.has('channels:read')) return null;
			try {
				const res = await (await api()).call('get_ChannelAccessList');
				return res.data.map((c) => ({ id: c.id, name: c.name, ...(c.handle ? { handle: c.handle } : {}), role: c.role }));
			} catch (error) {
				if (isApiClientError(error) && error.status === 403) return null;
				throw error;
			}
		})();
		return channels;
	};

	const label = (c: AccessChannel) => (c.handle ? `${c.id} (@${c.handle}, ${c.name})` : `${c.id} (${c.name})`);

	return {
		principal,
		lang,
		api,
		async channel(requested) {
			const list = await accessChannels();
			const picked = requested ?? (typeof answers.channel?.content?.channel_id === 'string' && answers.channel.action === 'accept' ? answers.channel.content.channel_id : undefined);
			if (picked) {
				if (!list) return { id: picked, name: picked, role: 'unknown' };
				const found = list.find((c) => c.id === picked || (c.handle && `@${c.handle}` === picked));
				if (!found) throw new ToolError('channel_not_accessible', copy('channel_not_yours', lang));
				return found;
			}
			if (answers.channel && answers.channel.action !== 'accept') throw new Cancelled();
			if (!list) return null;
			if (list.length === 0) throw new ToolError('no_channel', copy('no_channel', lang));
			if (list.length === 1) return list[0];
			if (mrtr) {
				throw new InputRequired('channel', {
					method: 'elicitation/create',
					params: {
						mode: 'form',
						message: copy('choose_channel', lang),
						requestedSchema: {
							type: 'object',
							properties: {
								channel_id: {
									type: 'string',
									title: copy('channel_field', lang),
									oneOf: list.map((c) => ({ const: c.id, title: c.handle ? `${c.name} (@${c.handle})` : c.name })),
								},
							},
							required: ['channel_id'],
						},
					},
				});
			}
			throw new ToolError('channel_required', copy('channel_required', lang, { list: list.map(label).join(', ') }), {
				channels: list.map((c) => ({ id: c.id, name: c.name, handle: c.handle ?? null, role: c.role })),
			});
		},
		async confirm(key, message) {
			if (confirmed) return;
			const answer = answers[`confirm:${key}`];
			if (answer) {
				if (answer.action === 'accept' && answer.content?.confirm === true) return;
				throw new Cancelled();
			}
			if (mrtr) {
				throw new InputRequired(`confirm:${key}`, {
					method: 'elicitation/create',
					params: {
						mode: 'form',
						message,
						requestedSchema: {
							type: 'object',
							properties: { confirm: { type: 'boolean', title: copy('confirm_field', lang), default: false } },
							required: ['confirm'],
						},
					},
				});
			}
			throw new ConfirmationNeeded(message);
		},
		async openLink(key, label, message, start) {
			const answer = answers[`url:${key}`];
			if (answer) {
				if (answer.action === 'accept') return { opened: true };
				throw new Cancelled();
			}
			const url = await createConnectLink(env, { sub: principal.userId, url: await start(), lang, label });
			if (!url) throw new ToolError('connect_unavailable', copy('connect_unavailable', lang));
			if (urlMode) {
				const elicitationId = new URL(url).searchParams.get('e') ?? key;
				throw new InputRequired(`url:${key}`, { method: 'elicitation/create', params: { mode: 'url', message, url, elicitationId } });
			}
			return { url };
		},
	};
}
