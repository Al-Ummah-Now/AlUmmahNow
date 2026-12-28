/**
 * Channel collaborations on a video (AUN-958, docs/features/collaborations.md). Behind the switch
 * `collaborations`: FEATURE_ROUTES answer 404 feature_off while it is off. The logic is
 * lib/collaborations.ts.
 *
 * - GET, PUT /api/videos/:id/collaborators, /api/live-streams/:id/collaborators    the owner side
 * - GET      /api/channels/:id/collaborations                                      invitations and joined videos
 * - GET      /api/collaborations/:id, POST …/accept, …/decline, …/withdraw         the invited channel
 * - GET, PUT /api/channels/:id/collaboration-settings
 */
import { z } from 'zod';
import { COLLABORATION_AUDIENCES, COLLABORATION_ITEM_KINDS, COLLABORATION_STATES, MAX_COLLABORATORS_RANGE, type CollaborationItemKind } from '@al-ummah/shared-types';
import { AppContext, AuthenticatedRoute } from '../../base';
import { apiError } from '../../lib/api-error';
import { purgeSectionsCache } from '../../lib/channelSectionCache';
import { waitUntilOf } from '../../lib/search/ownership';
import { requestChannels } from '../../lib/channelAccess';
import { executionCtxOf } from '../../lib/channelComments';
import {
	REFUSED_CHANNELS_PAGE,
	answerCollaboration,
	channelCollaborations,
	readCollaboration,
	readCollaborationSettings,
	readCollaborators,
	saveCollaborationSettings,
	saveCollaborators,
	type CollaborationAnswer,
} from '../../lib/collaborations';
import { CollaborationError, type CollaborationsEnv } from '../../lib/collaborationRows';
import { ResponseError } from '../../lib/types';
import { sendCollaborationNotices, type NoticeScope } from '../../lib/collaborationNotices';
import { inBackground } from '../../lib/websocket-notify';
import { NO_STORE } from '../channel/channelMembers';

const Id = z.string().min(1).max(200);
const IdParams = z.object({ id: Id.describe('Record id') });
const json = <T extends z.ZodType>(description: string, schema: T) => ({ description, content: { 'application/json': { schema } } });
const data = <T extends z.ZodType>(description: string, schema: T) => json(description, z.object({ success: z.boolean(), data: schema }));
const refusal = (description: string) => json(description, ResponseError);

const State = z.enum(COLLABORATION_STATES);
const ChannelBrief = z.object({
	id: z.string(),
	name: z.string().describe('Empty when the channel is gone or hidden'),
	nameLocalized: z.record(z.string(), z.string()).optional(),
	handle: z.string().optional(),
	avatarUrl: z.string().optional(),
});
const Collaborators = z.object({
	revision: z.string().describe('Sent back with the next save'),
	limit: z.number().int().describe('Collaborators one video can have, waiting invitations included'),
	collaborators: z
		.array(
			z.object({
				id: z.string(),
				channel: ChannelBrief,
				state: State,
				analytics: z.boolean(),
				invitedAt: z.string(),
				expiresAt: z.string().optional(),
				link: z.string().optional().describe('Waiting only: opens the invitation for the invited channel’s team, nobody else'),
				endedAt: z.string().optional(),
			}),
		)
		.describe('Open ones in the owner’s order, then the last declined, expired or withdrawn one of other channels'),
});
const Collaboration = z.object({
	id: z.string(),
	state: State,
	channel: ChannelBrief,
	ownerChannel: ChannelBrief,
	item: z
		.object({
			kind: z.enum(COLLABORATION_ITEM_KINDS),
			id: z.string(),
			title: z.string(),
			titleLocalized: z.record(z.string(), z.string()).optional(),
			thumbnailUrl: z.string().optional(),
			visibility: z.enum(['public', 'unlisted', 'private']),
			isShort: z.boolean(),
			scheduledFor: z.string().optional(),
		})
		.optional()
		.describe('While the invitation waits or is accepted'),
	analytics: z.boolean(),
	canAnswer: z.boolean().describe('The caller may accept, decline and withdraw (the channel’s owner and admins)'),
	invitedAt: z.string(),
	expiresAt: z.string().optional(),
	answeredAt: z.string().optional(),
	endedAt: z.string().optional(),
});
const Settings = z.object({ showInTabs: z.boolean(), whoCanInvite: z.enum(COLLABORATION_AUDIENCES), refusedChannels: z.array(ChannelBrief).describe('One page of the channels it takes no invitations from, the latest first'), refusedCursor: z.string().nullable().describe('Sent as `refusedCursor` for the next page; null at the end') });
const NOT_FOUND = refusal('not_found: also without a role on the channel');
const FORBIDDEN = refusal('forbidden: the caller’s role does not allow it');

/** Runs one of the library's calls and answers its refusals by their code. */
async function answered(c: AppContext, work: () => Promise<unknown>): Promise<Response> {
	try {
		return c.json({ success: true, data: await work() }, 200, NO_STORE);
	} catch (error) {
		if (!(error instanceof CollaborationError)) throw error;
		return apiError(c, error.status, error.code, error.data ? { data: error.data } : undefined, NO_STORE);
	}
}
const envOf = (c: AppContext): CollaborationsEnv => ({
	...(c.env as unknown as CollaborationsEnv),
	creditsChanged: (channelIds) => channelIds.forEach((id) => purgeSectionsCache(c.req.url, id, waitUntilOf(c as never))),
});
/** After the answer: what this request changed is told to the other side; the sweep has whatever this misses. */
const notify = (c: AppContext, scope: NoticeScope) => inBackground(c as never, 'collaboration-notices', () => sendCollaborationNotices(c.env as never, scope, executionCtxOf(c)));

abstract class CollaboratorsRead extends AuthenticatedRoute {
	abstract kind: CollaborationItemKind;
	schema = {
		tags: ['Collaborations'],
		summary: 'Channels credited on a video, and invitations',
		description: '🔒 The video’s channel: owner, admins and editors.',
		request: { params: IdParams },
		responses: { '200': data('The list', Collaborators), '403': FORBIDDEN, '404': NOT_FOUND },
	};
	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		return answered(c, () => readCollaborators(envOf(c), requestChannels(c as never), this.kind, params.id, this.getUserId(c)));
	}
}

const SaveBody = z.object({
	revision: z.string().max(64),
	// The admin's limit decides; this only bounds the body
	collaborators: z.array(z.object({ channelId: Id, analytics: z.boolean().optional().describe('May see this video’s analytics. New: off; left out for a saved one: unchanged') })).max(MAX_COLLABORATORS_RANGE.max * 2),
});

abstract class CollaboratorsSave extends AuthenticatedRoute {
	abstract kind: CollaborationItemKind;
	schema = {
		tags: ['Collaborations'],
		summary: 'Save the channels credited on a video',
		description:
			'🔒 The video’s channel: owner, admins and editors. The whole list, in order: new channels are invited, missing ones removed. Channels that can’t be invited come back in `refused`, always with the same code; the rest is saved. Someone who owns both channels is credited at once.',
		request: { params: IdParams, body: { content: { 'application/json': { schema: SaveBody } } } },
		responses: {
			'200': data('The list as saved', Collaborators.extend({ refused: z.array(z.object({ channelId: z.string(), code: z.literal('cannot_invite') })) })),
			'400': refusal('own_channel or duplicate_channel'),
			'403': FORBIDDEN,
			'404': NOT_FOUND,
			'409': refusal('changed_elsewhere (`data` is the list as it is now), collaborator_limit, live_not_ended or channel_moving; nothing was saved'),
			'429': refusal('rate_limited; nothing was saved'),
			'503': refusal('service_unavailable; nothing was saved'),
		},
	};
	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		return answered(c, async () => {
			const saved = await saveCollaborators(envOf(c), requestChannels(c as never), this.kind, params.id, this.getUserId(c), body);
			notify(c, { itemKind: this.kind, itemId: params.id });
			return saved;
		});
	}
}

export class VideoCollaboratorsFetch extends CollaboratorsRead {
	kind = 'video' as const;
}
export class VideoCollaboratorsUpdate extends CollaboratorsSave {
	kind = 'video' as const;
}
export class StreamCollaboratorsFetch extends CollaboratorsRead {
	kind = 'stream' as const;
}
export class StreamCollaboratorsUpdate extends CollaboratorsSave {
	kind = 'stream' as const;
}

export class ChannelCollaborationsList extends AuthenticatedRoute {
	schema = {
		tags: ['Collaborations'],
		summary: 'A channel’s invitations and joined videos',
		description: '🔒 Any role on the channel. Newest first; `waiting` is the number of invitations waiting for an answer.',
		request: { params: IdParams, query: z.object({ view: z.enum(['invitations', 'joined']).default('invitations'), cursor: z.string().max(200).optional() }) },
		responses: { '200': data('One page', z.object({ items: z.array(Collaboration), cursor: z.string().nullable(), waiting: z.number().int() })), '404': NOT_FOUND },
	};
	async handle(c: AppContext) {
		const { params, query } = await this.getValidatedData<typeof this.schema>();
		return answered(c, () => channelCollaborations(envOf(c), requestChannels(c as never), params.id, this.getUserId(c), query.view, query.cursor));
	}
}

export class CollaborationFetch extends AuthenticatedRoute {
	schema = {
		tags: ['Collaborations'],
		summary: 'One collaboration, for the invited channel',
		description: '🔒 Any role on the invited channel. Where the invitation link lands.',
		request: { params: IdParams },
		responses: { '200': data('The collaboration', Collaboration), '404': NOT_FOUND },
	};
	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		return answered(c, () => readCollaboration(envOf(c), requestChannels(c as never), params.id, this.getUserId(c)));
	}
}

const answerResponses = {
	'200': data('The collaboration as it is now', Collaboration),
	'403': FORBIDDEN,
	'404': NOT_FOUND,
	'409': refusal('invitation_closed: answered, removed, expired, or the video was moved or deleted. accept_after_live, accepting only: the stream is on air again; item_not_ready, accepting only: the video or recording cannot be shown yet. In both the invitation still waits, with the same end date. channel_moving, not when leaving: one of the channels is being given to another person'),
	'503': refusal('service_unavailable; nothing was changed'),
};

abstract class CollaborationAnswerRoute extends AuthenticatedRoute {
	abstract answer: CollaborationAnswer;
	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<{ request: { params: typeof IdParams } }>();
		return answered(c, async () => {
			const done = await answerCollaboration(envOf(c), requestChannels(c as never), params.id, this.getUserId(c), this.answer);
			notify(c, { collaborationId: params.id });
			return done;
		});
	}
}

export class CollaborationAccept extends CollaborationAnswerRoute {
	answer = 'accept' as const;
	schema = { tags: ['Collaborations'], summary: 'Accept an invitation', description: '🔒 The invited channel’s owner and admins.', request: { params: IdParams }, responses: answerResponses };
}

export class CollaborationWithdraw extends CollaborationAnswerRoute {
	answer = 'withdraw' as const;
	schema = { tags: ['Collaborations'], summary: 'Leave a video', description: '🔒 The credited channel’s owner and admins, at any time.', request: { params: IdParams }, responses: answerResponses };
}

export class CollaborationDecline extends AuthenticatedRoute {
	schema = {
		tags: ['Collaborations'],
		summary: 'Decline an invitation',
		description: '🔒 The invited channel’s owner and admins.',
		request: {
			params: IdParams,
			body: { required: false, content: { 'application/json': { schema: z.object({ refuseChannel: z.boolean().optional().describe('Take no more invitations from the channel that sent it') }).optional() } } },
		},
		responses: answerResponses,
	};
	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		return answered(c, async () => {
			const done = await answerCollaboration(envOf(c), requestChannels(c as never), params.id, this.getUserId(c), 'decline', { refuseChannel: body?.refuseChannel === true });
			notify(c, { collaborationId: params.id });
			return done;
		});
	}
}

export class CollaborationSettingsFetch extends AuthenticatedRoute {
	schema = {
		tags: ['Collaborations'],
		summary: 'A channel’s collaboration settings',
		description: '🔒 The channel’s owner and admins.',
		request: { params: IdParams, query: z.object({ refusedCursor: z.string().max(200).optional() }) },
		responses: { '200': data('The settings', Settings), '403': FORBIDDEN, '404': NOT_FOUND },
	};
	async handle(c: AppContext) {
		const { params, query } = await this.getValidatedData<typeof this.schema>();
		return answered(c, () => readCollaborationSettings(envOf(c), requestChannels(c as never), params.id, this.getUserId(c), query.refusedCursor));
	}
}

export class CollaborationSettingsUpdate extends AuthenticatedRoute {
	schema = {
		tags: ['Collaborations'],
		summary: 'Change a channel’s collaboration settings',
		description: '🔒 The channel’s owner and admins. What is left out stays as it is.',
		request: {
			params: IdParams,
			body: {
				content: {
					'application/json': {
						schema: z.object({
							showInTabs: z.boolean().optional().describe('Show videos it is credited on in its own tabs'),
							whoCanInvite: z.enum(COLLABORATION_AUDIENCES).optional().describe('subscribed: channels its owner subscribes to'),
							refuseChannels: z.array(Id).max(REFUSED_CHANNELS_PAGE).optional().describe('Channels to take no more invitations from, added to the list'),
							allowChannels: z.array(Id).max(REFUSED_CHANNELS_PAGE).optional().describe('Channels taken off the list'),
						}),
					},
				},
			},
		},
		responses: { '200': data('The settings as saved, with the first page of refused channels', Settings), '403': FORBIDDEN, '404': refusal('not_found: no role on the channel, or a channel to refuse that is not there; nothing was saved') },
	};
	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		return answered(c, () => saveCollaborationSettings(envOf(c), requestChannels(c as never), params.id, this.getUserId(c), body));
	}
}
