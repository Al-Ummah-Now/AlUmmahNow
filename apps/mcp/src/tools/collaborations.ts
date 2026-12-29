/**
 * Channel collaborations on a video (AUN-958, docs/features/collaborations.md): the owner side's list, the
 * invited channel's answers, and who may invite a channel. The person confirms what puts a channel's name on
 * a video (accept) and what takes one off it (remove, withdraw).
 */
import { agentCopy, COLLABORATION_AUDIENCES, editCollaborators, MAX_COLLABORATORS_RANGE, type CollaboratorsEdit } from '@al-ummah/shared-types';
import type { ApiClient } from '@al-ummah/api-client';
import { z } from 'zod';
import { copy } from '../copy';
import { channelIdArg, confirmTokenArg, idempotencyArg } from './args';
import { channelOrThrow } from './group-a';
import { defineTool, ToolError, type Lang, type ToolContext } from './types';

const id = z.string().min(1).max(120);
const channelRef = z.string().min(1).max(120);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const itemArgs = {
	video_id: id.optional().describe('The video (Shorts and premieres too)'),
	stream_id: id.optional().describe('Instead of video_id: the recording of a live stream that has ended'),
};

const invalid = (ctx: ToolContext, issues: string) => new ToolError('invalid_arguments', copy('invalid_arguments', ctx.lang, { issues }));
function need<T>(ctx: ToolContext, value: T | undefined, field: string, what: string): T {
	if (value === undefined) throw invalid(ctx, `${field} is required for ${what}`);
	return value;
}
const nameOf = (channel: { id: string; name: string; nameLocalized?: Record<string, string> }, lang: Lang) => channel.nameLocalized?.[lang] || channel.name || channel.id;

/** The list of a video or of a recording, and how to save it. */
function itemOf(ctx: ToolContext, api: ApiClient, args: { video_id?: string; stream_id?: string }) {
	if (!args.video_id === !args.stream_id) throw invalid(ctx, 'give either video_id or stream_id');
	const path = { id: (args.video_id ?? args.stream_id)! };
	return {
		read: () => (args.video_id ? api.call('get_VideoCollaboratorsFetch', { path }) : api.call('get_StreamCollaboratorsFetch', { path })),
		save: (body: { revision: string; collaborators: Array<{ channelId: string; analytics: boolean }> }) =>
			args.video_id ? api.call('put_VideoCollaboratorsUpdate', { path, body }) : api.call('put_StreamCollaboratorsUpdate', { path, body }),
	};
}

/** Channel ids as given; an @handle is looked up. */
const channelIds = (api: ApiClient, refs: readonly string[]) =>
	Promise.all(refs.map(async (ref) => (ref.startsWith('@') ? (await api.call('get_ChannelByHandleFetch', { path: { handle: ref.slice(1) } })).id : ref)));

export const listCollaborations = defineTool({
	name: 'aun_list_collaborations',
	title: { en: 'Collaborations', ar: 'التعاون' },
	description: {
		en: 'Reads channel collaborations: the channels named on one of the person’s videos and the invitations to it (video), the invitations their channel received (invitations), the videos it is named on (joined), one of these (one), links to watch the video before answering (preview), that video’s analytics when its channel shares them (analytics), or who may invite the channel (settings).',
		ar: 'يعرض التعاون بين القنوات: القنوات المذكورة على أحد مرئيات الشخص والدعوات إليه (video)، والدعوات التي وصلت إلى قناته (invitations)، والمرئيات التي تشارك فيها (joined)، أو واحدًا منها (one)، أو روابط مشاهدة المرئي قبل الرد (preview)، أو تحليلاته إن أتاحتها قناته (analytics)، أو من يمكنه دعوة القناة (settings).',
	},
	scopes: ['channels:read', 'videos:read', 'analytics:read'],
	annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	input: z.object({
		view: z.enum(['video', 'invitations', 'joined', 'one', 'preview', 'analytics', 'settings']),
		...itemArgs,
		collaboration_id: id.optional().describe('one, preview, analytics'),
		date_from: date.optional().describe('analytics'),
		date_to: date.optional().describe('analytics'),
		tz: z.string().max(64).optional().describe('analytics: IANA time zone'),
		cursor: z.string().max(200).optional().describe('invitations, joined: the previous page’s cursor; settings: its refusedCursor'),
		channel_id: channelIdArg,
	}),
	scopeFor: (args) => (args.view === 'video' || args.view === 'preview' ? 'videos:read' : args.view === 'analytics' ? 'analytics:read' : 'channels:read'),
	operations: ['get_VideoCollaboratorsFetch', 'get_StreamCollaboratorsFetch', 'get_ChannelCollaborationsList', 'get_CollaborationFetch', 'get_CollaborationPreview', 'get_CollaborationAnalytics', 'get_CollaborationSettingsFetch', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const api = await ctx.api();
		const one = () => ({ id: need(ctx, args.collaboration_id, 'collaboration_id', args.view) });
		switch (args.view) {
			case 'video':
				return { structured: { ...(await itemOf(ctx, api, args).read()).data } };
			case 'invitations':
			case 'joined': {
				const channel = await channelOrThrow(ctx, args.channel_id);
				return { structured: { ...(await api.call('get_ChannelCollaborationsList', { path: { id: channel.id }, query: { view: args.view, ...(args.cursor ? { cursor: args.cursor } : {}) } })).data } };
			}
			case 'one':
				return { structured: { collaboration: (await api.call('get_CollaborationFetch', { path: one() })).data } };
			case 'preview':
				return { structured: { preview: (await api.call('get_CollaborationPreview', { path: one() })).data } };
			case 'analytics': {
				const query = { ...(args.date_from ? { dateFrom: args.date_from } : {}), ...(args.date_to ? { dateTo: args.date_to } : {}), ...(args.tz ? { tz: args.tz } : {}) };
				return { structured: { analytics: (await api.call('get_CollaborationAnalytics', { path: one(), query })).data } };
			}
			case 'settings': {
				const channel = await channelOrThrow(ctx, args.channel_id);
				return { structured: { settings: (await api.call('get_CollaborationSettingsFetch', { path: { id: channel.id }, query: args.cursor ? { refusedCursor: args.cursor } : {} })).data } };
			}
		}
	},
});

export const manageCollaborators = defineTool({
	name: 'aun_manage_collaborators',
	title: { en: 'Manage a video’s collaborators', ar: 'إدارة القنوات المتعاونة على مرئي' },
	description: {
		en: 'Names other channels on one of the person’s videos: invites channels (each appears once it accepts), removes one or cancels its invitation (the person confirms), lets one see the video’s analytics or not, or sets the order viewers see. Channels that can’t be invited come back in “refused”.',
		ar: 'يذكر قنوات أخرى على أحد مرئيات الشخص: يدعو قنوات (تظهر كل قناة بعد قبولها)، أو يزيل قناة أو يلغي دعوتها (بعد تأكيد الشخص)، أو يتيح لها تحليلات المرئي أو يمنعها، أو يحدد الترتيب الذي يراه المشاهدون. القنوات التي لا يمكن دعوتها تعود في «refused».',
	},
	scopes: ['videos:write', 'channels:read'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['invite', 'remove', 'share_analytics', 'order']),
		...itemArgs,
		channels: z.array(channelRef).min(1).max(MAX_COLLABORATORS_RANGE.max).describe('Channel ids or @handles. invite: whom to ask; order: the order to show; remove, share_analytics: exactly one'),
		analytics: z.boolean().optional().describe('invite, share_analytics: whether the channel sees this video’s analytics (invite: off unless true)'),
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	operations: ['get_VideoCollaboratorsFetch', 'get_StreamCollaboratorsFetch', 'put_VideoCollaboratorsUpdate', 'put_StreamCollaboratorsUpdate', 'get_ChannelByHandleFetch'],
	async run(args, ctx) {
		const single = args.action === 'remove' || args.action === 'share_analytics';
		if (single && args.channels.length !== 1) throw invalid(ctx, `${args.action} takes one channel`);
		const analytics = args.action === 'share_analytics' ? need(ctx, args.analytics, 'analytics', args.action) : args.analytics;
		const api = await ctx.api();
		const item = itemOf(ctx, api, args);
		const [ids, { data: now }] = await Promise.all([channelIds(api, args.channels), item.read()]);
		const edit: CollaboratorsEdit =
			args.action === 'invite'
				? { action: 'invite', channelIds: ids, analytics }
				: args.action === 'order'
					? { action: 'order', channelIds: ids }
					: args.action === 'remove'
						? { action: 'remove', channelId: ids[0] }
						: { action: 'share_analytics', channelId: ids[0], analytics: analytics === true };
		const next = editCollaborators(now.collaborators, edit);
		if ('missing' in next) throw invalid(ctx, `${next.missing} is not a collaborator of this video`);
		if (args.action === 'remove') {
			const row = now.collaborators.find((r) => r.channel.id === ids[0] && (r.state === 'waiting' || r.state === 'accepted'))!;
			await ctx.confirm('collaborator', agentCopy(row.state === 'waiting' ? 'confirm_collaborator_cancel' : 'confirm_collaborator_remove', ctx.lang, { channel: nameOf(row.channel, ctx.lang) }));
		}
		return { structured: { ...(await item.save({ revision: now.revision, collaborators: next.collaborators })).data } };
	},
});

export const answerCollaboration = defineTool({
	name: 'aun_answer_collaboration',
	title: { en: 'Answer a collaboration invitation', ar: 'الرد على دعوة تعاون' },
	description: {
		en: 'Accepts or declines an invitation to be named on another channel’s video, or takes the person’s channel off a video it is named on (withdraw). The person confirms accepting and withdrawing. Only the owner and admins of the invited channel can answer.',
		ar: 'يقبل دعوة إلى ذكر القناة على مرئي لقناة أخرى أو يرفضها، أو يسحب قناة الشخص من مرئي تشارك فيه (withdraw). يؤكد الشخص القبول والانسحاب. الرد لمالك القناة المدعوة ومشرفيها فقط.',
	},
	scopes: ['channels:write', 'channels:read'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['accept', 'decline', 'withdraw']),
		collaboration_id: id,
		refuse_channel: z.boolean().optional().describe('decline: also don’t allow invitations from this channel (can be undone in the settings)'),
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	operations: ['get_CollaborationFetch', 'post_CollaborationAccept', 'post_CollaborationDecline', 'post_CollaborationWithdraw'],
	async run(args, ctx) {
		const api = await ctx.api();
		const path = { id: args.collaboration_id };
		if (args.action === 'decline') return { structured: { collaboration: (await api.call('post_CollaborationDecline', { path, body: args.refuse_channel ? { refuseChannel: true } : {} })).data } };
		if (args.refuse_channel) throw invalid(ctx, 'refuse_channel goes with decline');
		const { data: row } = await api.call('get_CollaborationFetch', { path });
		const title = row.item && (row.item.titleLocalized?.[ctx.lang] || row.item.title);
		const text = {
			channel: nameOf(row.ownerChannel, ctx.lang),
			own: nameOf(row.channel, ctx.lang),
			video: title ? agentCopy('collaboration_video', ctx.lang, { title }) : agentCopy('collaboration_video_untitled', ctx.lang),
		};
		if (args.action === 'accept') {
			await ctx.confirm('collaboration', agentCopy('confirm_collaboration_accept', ctx.lang, text));
			return { structured: { collaboration: (await api.call('post_CollaborationAccept', { path })).data } };
		}
		await ctx.confirm('collaboration', agentCopy('confirm_collaboration_withdraw', ctx.lang, text));
		return { structured: { collaboration: (await api.call('post_CollaborationWithdraw', { path })).data } };
	},
});

export const updateCollaborationSettings = defineTool({
	name: 'aun_update_collaboration_settings',
	title: { en: 'Collaboration settings', ar: 'إعدادات التعاون' },
	description: {
		en: 'Sets who can invite the person’s channel to a video, whether the videos it is named on also show in its Videos, Shorts and Live tabs, and which channels can’t invite it. What is left out stays as it is.',
		ar: 'يحدد من يمكنه دعوة قناة الشخص إلى مرئي، وهل تظهر المرئيات التي تشارك فيها ضمن المرئيات والمقاطع القصيرة والبث أيضًا، والقنوات التي لا يمكنها دعوتها. ما لا يُذكر يبقى كما هو.',
	},
	scopes: ['channels:write', 'channels:read'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	input: z.object({
		who_can_invite: z.enum(COLLABORATION_AUDIENCES).optional().describe('anyone; subscribed: only channels this channel subscribes to; nobody'),
		show_in_tabs: z.boolean().optional(),
		refuse_channels: z.array(channelRef).min(1).max(50).optional().describe('Channel ids or @handles that can no longer invite this channel'),
		allow_channels: z.array(channelRef).min(1).max(50).optional().describe('Channel ids or @handles that can invite it again'),
		channel_id: channelIdArg,
		idempotency_key: idempotencyArg,
	}),
	operations: ['put_CollaborationSettingsUpdate', 'get_ChannelByHandleFetch', 'get_ChannelAccessList'],
	async run(args, ctx) {
		if (args.who_can_invite === undefined && args.show_in_tabs === undefined && !args.refuse_channels && !args.allow_channels) throw invalid(ctx, 'nothing to change');
		const channel = await channelOrThrow(ctx, args.channel_id);
		const api = await ctx.api();
		const [refuse, allow] = await Promise.all([channelIds(api, args.refuse_channels ?? []), channelIds(api, args.allow_channels ?? [])]);
		const body = {
			...(args.who_can_invite === undefined ? {} : { whoCanInvite: args.who_can_invite }),
			...(args.show_in_tabs === undefined ? {} : { showInTabs: args.show_in_tabs }),
			...(refuse.length ? { refuseChannels: refuse } : {}),
			...(allow.length ? { allowChannels: allow } : {}),
		};
		return { structured: { settings: (await api.call('put_CollaborationSettingsUpdate', { path: { id: channel.id }, body })).data } };
	},
});

export const COLLABORATION_TOOLS = [listCollaborations, manageCollaborators, answerCollaboration, updateCollaborationSettings];
