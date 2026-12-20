/**
 * Group A (wiki AUN-AGENTS §5.2): identity, channels, team, invitations, ownership moves, brand
 * kit and upload defaults. Permanent channel deletion is never a tool (AGT-D10) and an agent never
 * makes anyone an owner: ownership only moves through a move offer the person confirms.
 */
import { agentCopy, CHANNEL_LINK_TITLE_MAX, CHANNEL_ROLES_AR, CHANNEL_ROLES_EN, MAX_CHANNEL_LINKS, VIDEO_TITLE_MAX } from '@al-ummah/shared-types';
import { z } from 'zod';
import { RESOURCE_SCOPES } from '../auth/token';
import { copy } from '../copy';
import { channelIdArg, idempotencyArg, confirmTokenArg, localizedText } from './args';
import { defineTool, ToolError, type Lang, type ToolContext } from './types';

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const roleName = (role: string, lang: Lang) => {
	const roles = (lang === 'ar' ? CHANNEL_ROLES_AR : CHANNEL_ROLES_EN).roles as Record<string, string>;
	return roles[role] ?? role;
};

export async function channelOrThrow(ctx: ToolContext, requested: string | undefined) {
	const channel = await ctx.channel(requested);
	if (!channel) throw new ToolError('channel_required', copy('channel_required', ctx.lang, { list: '—' }));
	return channel;
}

export const whoami = defineTool({
	name: 'aun_whoami',
	title: { en: 'Who am I', ar: 'من أنا' },
	description: {
		en: 'The Al Ummah Now account this app acts for: the person, the app, the access it was granted and what it is missing, the channels the person can act as, and which features are on for them.',
		ar: 'حساب الأمة الآن الذي يعمل هذا التطبيق باسمه: الشخص والتطبيق والصلاحيات الممنوحة وما ينقصه منها، والقنوات التي يمكنه العمل باسمها، والميزات المتاحة له.',
	},
	scopes: ['channels:read'],
	alwaysListed: true,
	annotations: RO,
	input: z.object({ idempotency_key: idempotencyArg }),
	operations: ['get_ChannelAccessList', 'get_MyFeatures'],
	meta: { 'openai/profile': true },
	async run(_args, ctx) {
		const granted = [...ctx.principal.scopes];
		const missing = RESOURCE_SCOPES.filter((s) => !ctx.principal.scopes.has(s));
		const api = await ctx.api();
		const [channels, features] = await Promise.all([
			ctx.principal.scopes.has('channels:read') ? api.call('get_ChannelAccessList').then((r) => r.data) : Promise.resolve(null),
			ctx.principal.scopes.has('videos:read') ? api.call('get_MyFeatures').then((r) => r.features).catch(() => null) : Promise.resolve(null),
		]);
		return {
			summary: ctx.principal.email ?? ctx.principal.userId,
			structured: {
				user: { id: ctx.principal.userId, ...(ctx.principal.email ? { email: ctx.principal.email } : {}) },
				app: { clientId: ctx.principal.clientId },
				scopes: { granted, missing },
				channels: channels?.map((c) => ({ id: c.id, name: c.name, handle: c.handle ?? null, role: c.role, isMain: c.isMain })) ?? null,
				features,
			},
		};
	},
});

export const listChannels = defineTool({
	name: 'aun_list_channels',
	title: { en: 'List my channels', ar: 'قنواتي' },
	description: {
		en: 'The channels the person owns, then the ones where they hold a channel role, each with the role and what it allows. Use a channel’s id as channel_id in other tools.',
		ar: 'القنوات التي يملكها الشخص، ثم القنوات التي له فيها دور، مع الدور وما يتيحه. استخدم معرّف القناة في channel_id مع الأدوات الأخرى.',
	},
	scopes: ['channels:read'],
	annotations: RO,
	input: z.object({ idempotency_key: idempotencyArg }),
	operations: ['get_ChannelAccessList'],
	async run(_args, ctx) {
		const res = await (await ctx.api()).call('get_ChannelAccessList');
		return { structured: { channels: res.data } };
	},
});

export const getChannel = defineTool({
	name: 'aun_get_channel',
	title: { en: 'Get a channel', ar: 'عرض قناة' },
	description: {
		en: 'A channel’s profile, about section, tabs and sections. Without channel_id: the channel the person acts as.',
		ar: 'ملف القناة وقسم «حول» وعلاماتها التبويبية وأقسامها. دون channel_id: القناة التي يعمل الشخص باسمها.',
	},
	scopes: ['channels:read'],
	annotations: RO,
	input: z.object({ channel_id: channelIdArg, idempotency_key: idempotencyArg }),
	operations: ['get_ChannelFetch', 'get_ChannelAbout', 'get_ChannelTabsFetch', 'get_ChannelSectionsList', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const channel = await channelOrThrow(ctx, args.channel_id);
		const api = await ctx.api();
		const id = channel.id;
		const [profile, about, tabs, sections] = await Promise.allSettled([
			api.call('get_ChannelFetch', { path: { id } }),
			api.call('get_ChannelAbout', { path: { id } }),
			api.call('get_ChannelTabsFetch', { path: { id } }),
			api.call('get_ChannelSectionsList', { path: { channelId: id } }),
		]);
		if (profile.status === 'rejected') throw profile.reason;
		const value = <T>(r: PromiseSettledResult<T>) => (r.status === 'fulfilled' ? r.value : null);
		return {
			summary: channel.name,
			structured: { channel: profile.value, about: value(about), tabs: value(tabs), sections: value(sections), role: channel.role },
		};
	},
});

const channelProfile = {
	name: z.string().min(1).max(100).optional().describe('Channel name'),
	name_localized: localizedText.describe('Channel name per language'),
	description: z.string().max(5000).optional(),
	description_localized: localizedText,
	default_allow_downloads: z.boolean().optional().describe('New uploads allow downloads'),
};

export const createChannel = defineTool({
	name: 'aun_create_channel',
	title: { en: 'Create a channel', ar: 'إنشاء قناة' },
	description: {
		en: 'Creates a channel the person owns. Needs a creator tier that allows another channel.',
		ar: 'ينشئ قناة يملكها الشخص. يتطلب باقة صانع محتوى تسمح بقناة إضافية.',
	},
	scopes: ['channels:write'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
	input: z.object({ ...channelProfile, name: z.string().min(1).max(100).describe('Channel name'), idempotency_key: idempotencyArg }),
	operations: ['post_ChannelCreate'],
	async run(args, ctx) {
		const res = await (await ctx.api()).call('post_ChannelCreate', {
			body: {
				name: args.name,
				...(args.name_localized ? { nameLocalized: args.name_localized } : {}),
				...(args.description !== undefined ? { description: args.description } : {}),
				...(args.description_localized ? { descriptionLocalized: args.description_localized } : {}),
				...(args.default_allow_downloads !== undefined ? { defaultAllowDownloads: args.default_allow_downloads } : {}),
			},
		});
		return { structured: { channel: res } };
	},
});

export const updateChannel = defineTool({
	name: 'aun_update_channel',
	title: { en: 'Update a channel', ar: 'تعديل قناة' },
	description: {
		en: 'Changes a channel’s profile (name, description, links, contact email, location, handle for owners) and its tabs. Channels are never deleted by agents.',
		ar: 'يغيّر ملف القناة (الاسم والوصف والروابط وبريد التواصل والموقع، والمعرّف للمالك) وعلاماتها التبويبية. لا يحذف الوكلاء القنوات أبدًا.',
	},
	scopes: ['channels:write'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	input: z.object({
		channel_id: channelIdArg,
		...channelProfile,
		handle: z.string().min(3).max(30).optional().describe('New @handle (owners only)'),
		links: z.array(z.object({ title: z.string().min(1).max(CHANNEL_LINK_TITLE_MAX), url: z.url().max(2048) })).max(MAX_CHANNEL_LINKS).optional(),
		contact_email: z.union([z.literal(''), z.email()]).optional(),
		location: z.string().max(100).optional(),
		default_tab: z.string().max(40).optional(),
		tabs: z.array(z.object({ id: z.string().min(1).max(40), visible: z.boolean().optional(), position: z.number().int().min(0).max(50).optional() })).max(20).optional(),
		idempotency_key: idempotencyArg,
	}),
	operations: ['put_ChannelUpdate', 'put_ChannelTabsUpdate', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const channel = await channelOrThrow(ctx, args.channel_id);
		const api = await ctx.api();
		const body = {
			...(args.name !== undefined ? { name: args.name } : {}),
			...(args.name_localized ? { nameLocalized: args.name_localized } : {}),
			...(args.description !== undefined ? { description: args.description } : {}),
			...(args.description_localized ? { descriptionLocalized: args.description_localized } : {}),
			...(args.default_allow_downloads !== undefined ? { defaultAllowDownloads: args.default_allow_downloads } : {}),
			...(args.handle !== undefined ? { handle: args.handle } : {}),
			...(args.links !== undefined ? { links: args.links } : {}),
			...(args.contact_email !== undefined ? { contactEmail: args.contact_email } : {}),
			...(args.location !== undefined ? { location: args.location } : {}),
		};
		const out: Record<string, unknown> = {};
		if (Object.keys(body).length) out.channel = await api.call('put_ChannelUpdate', { path: { id: channel.id }, body });
		if (args.tabs !== undefined || args.default_tab !== undefined) {
			out.tabs = await api.call('put_ChannelTabsUpdate', {
				path: { id: channel.id },
				body: { ...(args.default_tab !== undefined ? { defaultTab: args.default_tab } : {}), ...(args.tabs !== undefined ? { tabs: args.tabs } : {}) },
			});
		}
		return { structured: out };
	},
});

export const listChannelMembers = defineTool({
	name: 'aun_list_channel_members',
	title: { en: 'List channel team', ar: 'فريق القناة' },
	description: {
		en: 'The channel’s team (owner, admins, editors, moderators) and pending invitations; with include_activity, the latest team changes too.',
		ar: 'فريق القناة (المالك والمشرفون والمحررون والمراقبون) والدعوات المعلّقة، ومع include_activity آخر التغييرات في الفريق أيضًا.',
	},
	scopes: ['channels:read'],
	annotations: RO,
	input: z.object({ channel_id: channelIdArg, include_activity: z.boolean().optional(), idempotency_key: idempotencyArg }),
	operations: ['get_ChannelMembersList', 'get_ChannelAuditList', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const channel = await channelOrThrow(ctx, args.channel_id);
		const api = await ctx.api();
		const [members, activity] = await Promise.all([
			api.call('get_ChannelMembersList', { path: { id: channel.id } }),
			args.include_activity ? api.call('get_ChannelAuditList', { path: { id: channel.id }, query: { limit: 50 } }) : Promise.resolve(null),
		]);
		return { structured: { channelId: channel.id, members, ...(activity ? { activity } : {}) } };
	},
});

const TEAM_ROLE = z.enum(['admin', 'editor', 'moderator']);

export const manageChannelMembers = defineTool({
	name: 'aun_manage_channel_members',
	title: { en: 'Manage channel team', ar: 'إدارة فريق القناة' },
	description: {
		en: 'Invites someone to the channel team (by @handle or email), changes a member’s role, removes a member or cancels an invitation. The person confirms each change. No one can be made owner here.',
		ar: 'يدعو شخصًا إلى فريق القناة (بالمعرّف أو البريد)، أو يغيّر دور عضو، أو يزيل عضوًا، أو يلغي دعوة. يؤكد الشخص كل تغيير. لا يمكن جعل أحد مالكًا من هنا.',
	},
	scopes: ['channels:write'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	input: z.object({
		channel_id: channelIdArg,
		action: z.enum(['invite', 'set_role', 'remove', 'cancel_invite']),
		role: z.string().max(20).optional().describe('admin | editor | moderator (invite, set_role)'),
		handle: z.string().max(40).optional().describe('@handle to invite'),
		email: z.email().optional().describe('Email to invite'),
		user_id: z.string().max(120).optional().describe('Member to change or remove'),
		invite_id: z.string().max(120).optional().describe('Invitation to cancel'),
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	operations: ['post_ChannelInviteCreate', 'put_ChannelMemberUpdate', 'delete_ChannelMemberRemove', 'delete_ChannelInviteCancel', 'get_ChannelAccessList'],
	async run(args, ctx) {
		if (args.role === 'owner') throw new ToolError('owner_role_refused', copy('owner_role_refused', ctx.lang));
		const channel = await channelOrThrow(ctx, args.channel_id);
		const api = await ctx.api();
		const need = (value: string | undefined, field: string) => {
			if (!value) throw new ToolError('invalid_arguments', copy('invalid_arguments', ctx.lang, { issues: `${field} is required for ${args.action}` }));
			return value;
		};
		switch (args.action) {
			case 'invite': {
				const role = TEAM_ROLE.parse(need(args.role, 'role'));
				const target = args.handle ?? need(args.email, 'handle or email');
				await ctx.confirm('member', agentCopy('confirm_member_change', ctx.lang, { role: roleName(role, ctx.lang), channel: channel.name, target }));
				const res = await api.call('post_ChannelInviteCreate', { path: { id: channel.id }, body: { role, ...(args.handle ? { handle: args.handle } : { email: args.email }) } });
				return { structured: { invited: res } };
			}
			case 'set_role': {
				const role = TEAM_ROLE.parse(need(args.role, 'role'));
				const userId = need(args.user_id, 'user_id');
				await ctx.confirm('member', agentCopy('confirm_member_change', ctx.lang, { role: roleName(role, ctx.lang), channel: channel.name, target: userId }));
				const res = await api.call('put_ChannelMemberUpdate', { path: { id: channel.id, userId }, body: { role } });
				return { structured: { member: res } };
			}
			case 'remove': {
				const userId = need(args.user_id, 'user_id');
				await ctx.confirm('member', agentCopy('confirm_member_remove', ctx.lang, { channel: channel.name, target: userId }));
				const res = await api.call('delete_ChannelMemberRemove', { path: { id: channel.id, userId } });
				return { structured: { removed: res } };
			}
			case 'cancel_invite': {
				const inviteId = need(args.invite_id, 'invite_id');
				await ctx.confirm('member', agentCopy('confirm_invite_cancel', ctx.lang, { channel: channel.name, target: inviteId }));
				const res = await api.call('delete_ChannelInviteCancel', { path: { id: channel.id, inviteId } });
				return { structured: { cancelled: res } };
			}
		}
	},
	scopeFor: () => 'channels:write',
});

export const manageChannelInvites = defineTool({
	name: 'aun_manage_channel_invites',
	title: { en: 'My channel invitations', ar: 'دعواتي إلى القنوات' },
	description: {
		en: 'Lists the invitations the person received to join channel teams, or accepts or declines one (the person confirms).',
		ar: 'يعرض الدعوات التي تلقاها الشخص للانضمام إلى فرق القنوات، أو يقبل دعوة أو يرفضها (بعد تأكيد الشخص).',
	},
	scopes: ['channels:read', 'channels:write'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['list', 'accept', 'decline']),
		invite_id: z.string().max(120).optional(),
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	scopeFor: (args) => (args.action === 'list' ? 'channels:read' : 'channels:write'),
	operations: ['get_MyChannelInvites', 'post_ChannelInviteAccept', 'post_ChannelInviteDecline'],
	async run(args, ctx) {
		const api = await ctx.api();
		const res = await api.call('get_MyChannelInvites');
		if (args.action === 'list') return { structured: { invites: res.data.invites } };
		const invite = res.data.invites.find((i) => i.id === args.invite_id);
		if (!invite) throw new ToolError('not_found', copy('invalid_arguments', ctx.lang, { issues: 'invite_id is not one of your invitations' }));
		if (args.action === 'accept') {
			await ctx.confirm('invite', agentCopy('confirm_invite_accept', ctx.lang, { channel: invite.channel.name, role: roleName(invite.role, ctx.lang) }));
			return { structured: { accepted: await api.call('post_ChannelInviteAccept', { path: { id: invite.id } }) } };
		}
		await ctx.confirm('invite', agentCopy('confirm_invite_decline', ctx.lang, { channel: invite.channel.name }));
		return { structured: { declined: await api.call('post_ChannelInviteDecline', { path: { id: invite.id } }) } };
	},
});

export const manageMoveOffers = defineTool({
	name: 'aun_manage_move_offers',
	title: { en: 'Channel ownership moves', ar: 'نقل ملكية القنوات' },
	description: {
		en: 'Moves a channel to another owner: lists who can receive it, the channel’s offer and the person’s own offers, makes an offer (confirm_text must be the channel’s @handle, typed by the person), withdraws one, or accepts or declines an offer made to the person. Every change is confirmed.',
		ar: 'ينقل قناة إلى مالك آخر: يعرض من يمكنه استلامها، وعرض القناة الحالي وعروض الشخص، ويقدّم عرضًا (يجب أن يكون confirm_text معرّف القناة كما كتبه الشخص)، أو يسحب عرضًا، أو يقبل عرضًا مقدّمًا للشخص أو يرفضه. يُؤكَّد كل تغيير.',
	},
	scopes: ['channels:read', 'channels:write'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['receivers', 'channel_offer', 'my_offers', 'get', 'offer', 'cancel', 'accept', 'decline']),
		channel_id: channelIdArg,
		offer_id: z.string().max(120).optional(),
		to_user_id: z.string().max(200).optional().describe('offer: the channel admin who will own it'),
		confirm_text: z.string().max(200).optional().describe('offer: the channel’s @handle as the person typed it'),
		keep_contact_email: z.boolean().optional(),
		query: z.string().max(100).optional().describe('receivers: filter by name'),
		side: z.enum(['received', 'sent']).optional(),
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	scopeFor: (args) => (['receivers', 'channel_offer', 'my_offers', 'get'].includes(args.action) ? 'channels:read' : 'channels:write'),
	operations: [
		'get_ChannelMoveReceivers',
		'get_ChannelMoveStateFetch',
		'get_MyMoveOffers',
		'get_MoveOfferFetch',
		'post_ChannelMoveOfferCreate',
		'delete_MoveOfferCancel',
		'post_MoveOfferAccept',
		'post_MoveOfferDecline',
		'get_ChannelAccessList',
	],
	async run(args, ctx) {
		const api = await ctx.api();
		const need = (value: string | undefined, field: string) => {
			if (!value) throw new ToolError('invalid_arguments', copy('invalid_arguments', ctx.lang, { issues: `${field} is required for ${args.action}` }));
			return value;
		};
		switch (args.action) {
			case 'receivers': {
				const channel = await channelOrThrow(ctx, args.channel_id);
				return { structured: { receivers: await api.call('get_ChannelMoveReceivers', { path: { id: channel.id }, query: args.query ? { q: args.query } : {} }) } };
			}
			case 'channel_offer': {
				const channel = await channelOrThrow(ctx, args.channel_id);
				return { structured: { state: await api.call('get_ChannelMoveStateFetch', { path: { id: channel.id } }) } };
			}
			case 'my_offers':
				return { structured: { offers: await api.call('get_MyMoveOffers', { query: args.side ? { side: args.side } : {} }) } };
			case 'get':
				return { structured: { offer: await api.call('get_MoveOfferFetch', { path: { id: need(args.offer_id, 'offer_id') } }) } };
			case 'offer': {
				const channel = await channelOrThrow(ctx, args.channel_id);
				const toUserId = need(args.to_user_id, 'to_user_id');
				const typed = need(args.confirm_text, 'confirm_text');
				await ctx.confirm('move', agentCopy('confirm_move_offer', ctx.lang, { channel: channel.name, target: toUserId }));
				const res = await api.call('post_ChannelMoveOfferCreate', {
					path: { id: channel.id },
					body: { toUserId, confirm: typed, ...(args.keep_contact_email !== undefined ? { keepContactEmail: args.keep_contact_email } : {}) },
				});
				return { structured: { offer: res } };
			}
			case 'cancel':
			case 'accept':
			case 'decline': {
				const id = need(args.offer_id, 'offer_id');
				const offer = await api.call('get_MoveOfferFetch', { path: { id } });
				const name = (offer as { data?: { channel?: { name?: string | null; handle?: string | null } } }).data?.channel;
				const channelName = name?.name ?? (name?.handle ? `@${name.handle}` : id);
				const key = args.action === 'cancel' ? 'confirm_move_cancel' : args.action === 'accept' ? 'confirm_move_accept' : 'confirm_move_decline';
				await ctx.confirm('move', agentCopy(key, ctx.lang, { channel: channelName }));
				const op = args.action === 'cancel' ? 'delete_MoveOfferCancel' : args.action === 'accept' ? 'post_MoveOfferAccept' : 'post_MoveOfferDecline';
				return { structured: { [args.action]: await api.call(op, { path: { id } }) } };
			}
		}
	},
});

export const manageBrandKit = defineTool({
	name: 'aun_manage_brand_kit',
	title: { en: 'Brand kit', ar: 'هوية القناة' },
	description: {
		en: 'Reads or updates the Studio brand kit (name, colours, logo, intro and outro, lower third, watermark) and lists or deletes its saved assets.',
		ar: 'يقرأ هوية الاستوديو أو يحدّثها (الاسم والألوان والشعار والمقدمة والخاتمة والشريط السفلي والعلامة المائية)، ويعرض أصولها المحفوظة أو يحذفها.',
	},
	scopes: ['channels:read', 'channels:write'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	input: z.object({
		action: z.enum(['get', 'update', 'list_assets', 'get_asset', 'delete_asset']),
		channel_id: channelIdArg,
		brand_kit: z
			.object({
				name: z.object({ en: z.string().max(100).optional(), ar: z.string().max(100).optional() }),
				colors: z.object({ primary: z.string().max(20), secondary: z.string().max(20), text: z.string().max(20), background: z.string().max(20) }),
				logo: z.string().max(200).optional(),
				intro: z.string().max(200).optional(),
				outro: z.string().max(200).optional(),
				lowerThird: z.object({ style: z.enum(['bar', 'box', 'minimal']), position: z.enum(['start', 'center', 'end']) }),
				watermark: z.enum(['none', 'top-start', 'top-end', 'bottom-start', 'bottom-end']),
			})
			.optional()
			.describe('update: the whole brand kit'),
		asset_id: z.string().max(120).optional(),
		idempotency_key: idempotencyArg,
	}),
	scopeFor: (args) => (['get', 'list_assets', 'get_asset'].includes(args.action) ? 'channels:read' : 'channels:write'),
	operations: ['get_BrandKitGet', 'put_BrandKitPut', 'get_StudioAssetsList', 'get_StudioAssetGet', 'delete_StudioAssetDelete', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const channel = await ctx.channel(args.channel_id);
		const api = await ctx.api();
		const channelId = channel?.id;
		const need = (value: string | undefined, field: string) => {
			if (!value) throw new ToolError('invalid_arguments', copy('invalid_arguments', ctx.lang, { issues: `${field} is required for ${args.action}` }));
			return value;
		};
		switch (args.action) {
			case 'get':
				return { structured: { brandKit: await api.call('get_BrandKitGet', { channelId }) } };
			case 'update': {
				const body = args.brand_kit;
				if (!body) throw new ToolError('invalid_arguments', copy('invalid_arguments', ctx.lang, { issues: 'brand_kit is required for update' }));
				return { structured: { brandKit: await api.call('put_BrandKitPut', { channelId, body }) } };
			}
			case 'list_assets':
				return { structured: { assets: await api.call('get_StudioAssetsList', { channelId }) } };
			case 'get_asset':
				return { structured: { asset: await api.call('get_StudioAssetGet', { channelId, path: { assetId: need(args.asset_id, 'asset_id') } }) } };
			case 'delete_asset':
				return { structured: { deleted: await api.call('delete_StudioAssetDelete', { channelId, path: { assetId: need(args.asset_id, 'asset_id') } }) } };
		}
	},
});

const uploadTemplate = z
	.object({
		title: z.string().max(VIDEO_TITLE_MAX).optional(),
		titleLocalized: z.object({ en: z.string().max(VIDEO_TITLE_MAX), ar: z.string().max(VIDEO_TITLE_MAX) }).optional(),
		description: z.string().max(5000).optional(),
		descriptionLocalized: z.object({ en: z.string().max(5000), ar: z.string().max(5000) }).optional(),
		tags: z.array(z.string().max(100)).max(50).optional(),
		category: z.string().max(40).optional(),
		visibility: z.enum(['public', 'private', 'unlisted']).optional(),
		language: z.enum(['en', 'ar', 'ur', 'fr']).optional(),
		commentSettings: z.object({ enabled: z.boolean(), moderation: z.enum(['all', 'none', 'hold_all', 'hold_inappropriate']).optional() }).optional(),
		ageRestricted: z.boolean().optional(),
		madeForKids: z.boolean().optional(),
		license: z.enum(['standard', 'creative_commons']).optional(),
		paidPromotion: z.boolean().optional(),
	})
	.describe('Values new uploads start with');

export const manageUploadDefaults = defineTool({
	name: 'aun_manage_upload_defaults',
	title: { en: 'Upload defaults', ar: 'إعدادات الرفع الافتراضية' },
	description: {
		en: 'Lists, reads, creates, updates or deletes upload default templates, or makes one the default. New uploads without a visibility follow the default template.',
		ar: 'يعرض قوالب إعدادات الرفع الافتراضية أو يقرؤها أو ينشئها أو يعدّلها أو يحذفها، أو يجعل أحدها القالب الافتراضي. تتبع المرئيات الجديدة دون ظهور محدد القالبَ الافتراضي.',
	},
	scopes: ['videos:read', 'videos:write'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	input: z.object({
		action: z.enum(['list', 'get', 'create', 'update', 'delete', 'set_default']),
		template_id: z.string().max(120).optional(),
		name: z.string().min(1).max(100).optional(),
		name_localized: z.object({ en: z.string().max(100), ar: z.string().max(100) }).optional(),
		description: z.string().max(500).optional(),
		channel_id: channelIdArg,
		is_default: z.boolean().optional(),
		template: uploadTemplate.optional(),
		idempotency_key: idempotencyArg,
	}),
	scopeFor: (args) => (args.action === 'list' || args.action === 'get' ? 'videos:read' : 'videos:write'),
	operations: [
		'get_ListUploadDefaultsEndpoint',
		'get_GetUploadDefaultEndpoint',
		'post_CreateUploadDefaultEndpoint',
		'put_UpdateUploadDefaultEndpoint',
		'delete_DeleteUploadDefaultEndpoint',
		'put_SetDefaultTemplateEndpoint',
	],
	async run(args, ctx) {
		const api = await ctx.api();
		const need = <T>(value: T | undefined, field: string): T => {
			if (value === undefined || value === '') throw new ToolError('invalid_arguments', copy('invalid_arguments', ctx.lang, { issues: `${field} is required for ${args.action}` }));
			return value;
		};
		const fields = {
			...(args.name_localized ? { nameLocalized: args.name_localized } : {}),
			...(args.description !== undefined ? { description: args.description } : {}),
			...(args.channel_id ? { channelId: args.channel_id } : {}),
			...(args.is_default !== undefined ? { isDefault: args.is_default } : {}),
		};
		switch (args.action) {
			case 'list':
				return { structured: { templates: await api.call('get_ListUploadDefaultsEndpoint') } };
			case 'get':
				return { structured: { template: await api.call('get_GetUploadDefaultEndpoint', { path: { id: need(args.template_id, 'template_id') } }) } };
			case 'create':
				return {
					structured: {
						template: await api.call('post_CreateUploadDefaultEndpoint', { body: { name: need(args.name, 'name'), template: need(args.template, 'template'), ...fields } }),
					},
				};
			case 'update':
				return {
					structured: {
						template: await api.call('put_UpdateUploadDefaultEndpoint', {
							path: { id: need(args.template_id, 'template_id') },
							body: { ...(args.name ? { name: args.name } : {}), ...(args.template ? { template: args.template } : {}), ...fields } as never,
						}),
					},
				};
			case 'delete':
				return { structured: { deleted: await api.call('delete_DeleteUploadDefaultEndpoint', { path: { id: need(args.template_id, 'template_id') } }) } };
			case 'set_default':
				return { structured: { template: await api.call('put_SetDefaultTemplateEndpoint', { path: { id: need(args.template_id, 'template_id') } }) } };
		}
	},
});

export const GROUP_A = [
	whoami,
	listChannels,
	getChannel,
	createChannel,
	updateChannel,
	listChannelMembers,
	manageChannelMembers,
	manageChannelInvites,
	manageMoveOffers,
	manageBrandKit,
	manageUploadDefaults,
];
