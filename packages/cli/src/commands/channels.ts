/**
 * Group A on the command line (wiki AUN-AGENTS §5.2): channels, team, invitations, ownership
 * moves, brand kit and upload defaults. Same rules as the MCP tools: no permanent channel delete,
 * nobody is made owner except through a move offer, and every team or ownership change is
 * confirmed (--yes, or "yes" typed at the terminal).
 */
import { readFile } from 'node:fs/promises';
import { agentCopy, CHANNEL_ROLES_AR, CHANNEL_ROLES_EN } from '@al-ummah/shared-types';
import { UsageError } from '../args';
import { CliError, table, type Context } from '../context';

const TEAM_ROLES = ['admin', 'editor', 'moderator'] as const;

function need<T>(value: T | undefined, what: string): T {
	if (value === undefined || value === '') throw new UsageError(`Missing ${what}`);
	return value;
}

const roleName = (ctx: Context, role: string) => ((ctx.lang === 'ar' ? CHANNEL_ROLES_AR : CHANNEL_ROLES_EN).roles as Record<string, string>)[role] ?? role;

/** JSON read from --file (a brand kit, an upload template). */
async function jsonFile(ctx: Context, flag: string): Promise<Record<string, unknown>> {
	const path = need(ctx.args.str(flag), `--${flag} <file.json>`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(path, 'utf8'));
	} catch (error) {
		throw new CliError(2, ctx.t('json_file_bad', { file: path, reason: error instanceof Error ? error.message : String(error) }));
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new CliError(2, ctx.t('json_file_bad', { file: path, reason: 'not an object' }));
	return parsed as Record<string, unknown>;
}

const localized = (en: string | undefined, ar: string | undefined) =>
	en || ar ? { ...(en ? { en } : {}), ...(ar ? { ar } : {}) } : undefined;

export async function list(ctx: Context): Promise<void> {
	ctx.args.done();
	const channels = await ctx.channels();
	ctx.print({ channels }, () =>
		channels.length
			? table(
					[ctx.t('col_id'), ctx.t('col_handle'), ctx.t('col_role'), ctx.t('col_name')],
					channels.map((c) => [c.id, c.handle ? `@${c.handle}` : '', roleName(ctx, c.role), c.isMain ? `${c.name} (${ctx.t('main_channel')})` : c.name]),
				)
			: ctx.t('no_channels'),
	);
}

export async function get(ctx: Context): Promise<void> {
	ctx.args.done();
	const channel = await ctx.channel(ctx.args.positionals[0]);
	const api = await ctx.api();
	const [profile, about, tabs, sections] = await Promise.allSettled([
		api.call('get_ChannelFetch', { path: { id: channel.id } }),
		api.call('get_ChannelAbout', { path: { id: channel.id } }),
		api.call('get_ChannelTabsFetch', { path: { id: channel.id } }),
		api.call('get_ChannelSectionsList', { path: { channelId: channel.id } }),
	]);
	if (profile.status === 'rejected') throw profile.reason;
	const value = <T>(r: PromiseSettledResult<T>) => (r.status === 'fulfilled' ? r.value : null);
	ctx.print({ channel: profile.value, about: value(about), tabs: value(tabs), sections: value(sections), role: channel.role }, () =>
		table(
			[ctx.t('col_id'), ctx.t('col_handle'), ctx.t('col_role'), ctx.t('col_name')],
			[[channel.id, channel.handle ? `@${channel.handle}` : '', roleName(ctx, channel.role), channel.name]],
		),
	);
}

function profileBody(ctx: Context): Record<string, unknown> {
	const allow = ctx.args.bool('allow-downloads') ? true : ctx.args.bool('no-allow-downloads') ? false : undefined;
	const nameLocalized = localized(ctx.args.str('name-en'), ctx.args.str('name-ar'));
	const descriptionLocalized = localized(ctx.args.str('description-en'), ctx.args.str('description-ar'));
	const description = ctx.args.str('description');
	return {
		...(nameLocalized ? { nameLocalized } : {}),
		...(description !== undefined ? { description } : {}),
		...(descriptionLocalized ? { descriptionLocalized } : {}),
		...(allow !== undefined ? { defaultAllowDownloads: allow } : {}),
	};
}

export async function create(ctx: Context): Promise<void> {
	const name = need(ctx.args.str('name'), '--name');
	const body = { name, ...profileBody(ctx) };
	ctx.args.done();
	const res = await (await ctx.api()).call('post_ChannelCreate', { body: body as never });
	ctx.print({ channel: res }, () => ctx.t('channel_created', { name }));
}

export async function update(ctx: Context): Promise<void> {
	const channel = await ctx.channel(ctx.args.positionals[0]);
	const name = ctx.args.str('name');
	const handle = ctx.args.str('handle');
	const contactEmail = ctx.args.str('contact-email');
	const location = ctx.args.str('location');
	const defaultTab = ctx.args.str('default-tab');
	const links = ctx.args.list('link').map((l) => {
		const at = l.indexOf('=');
		if (at < 1) throw new UsageError('--link takes "Title=https://…"');
		return { title: l.slice(0, at), url: l.slice(at + 1) };
	});
	const body = {
		...(name !== undefined ? { name } : {}),
		...profileBody(ctx),
		...(handle !== undefined ? { handle: handle.replace(/^@/, '') } : {}),
		...(links.length ? { links } : {}),
		...(contactEmail !== undefined ? { contactEmail } : {}),
		...(location !== undefined ? { location } : {}),
	};
	ctx.args.done();
	const api = await ctx.api();
	const out: Record<string, unknown> = {};
	if (Object.keys(body).length) out.channel = await api.call('put_ChannelUpdate', { path: { id: channel.id }, body: body as never });
	if (defaultTab !== undefined) out.tabs = await api.call('put_ChannelTabsUpdate', { path: { id: channel.id }, body: { defaultTab } as never });
	if (!Object.keys(out).length) throw new UsageError('Nothing to change');
	ctx.print(out, () => ctx.t('channel_updated', { name: channel.name }));
}

export async function members(ctx: Context): Promise<void> {
	const [action = 'list', ...rest] = ctx.args.positionals;
	const api = await ctx.api();
	if (action === 'list') {
		const includeActivity = ctx.args.bool('include-activity');
		ctx.args.done();
		const channel = await ctx.channel(rest[0]);
		const [team, activity] = await Promise.all([
			api.call('get_ChannelMembersList', { path: { id: channel.id } }),
			includeActivity ? api.call('get_ChannelAuditList', { path: { id: channel.id }, query: { limit: 50 } }) : Promise.resolve(null),
		]);
		const rows = ((team as { data?: { members?: { userId: string; name?: string; displayName?: string; role: string }[] } }).data?.members ?? []).map((m) => [
			m.userId,
			roleName(ctx, m.role),
			m.displayName ?? m.name ?? '',
		]);
		ctx.print({ channelId: channel.id, members: team, ...(activity ? { activity } : {}) }, () =>
			table([ctx.t('col_id'), ctx.t('col_role'), ctx.t('col_name')], rows),
		);
		return;
	}
	const role = ctx.args.oneOf('role', [...TEAM_ROLES, 'owner']);
	if (role === 'owner') throw new CliError(2, ctx.t('owner_role_refused'));
	const handle = ctx.args.str('handle');
	const email = ctx.args.str('email');
	ctx.args.done();
	const channel = await ctx.channel();
	switch (action) {
		case 'invite': {
			const r = need(role, '--role admin|editor|moderator');
			const target = handle ?? need(email, '--handle or --email');
			await ctx.confirm(agentCopy('confirm_member_change', ctx.lang, { role: roleName(ctx, r), channel: channel.name, target }));
			const res = await api.call('post_ChannelInviteCreate', { path: { id: channel.id }, body: { role: r, ...(handle ? { handle: handle.replace(/^@/, '') } : { email }) } as never });
			ctx.print({ invited: res }, () => ctx.t('done'));
			return;
		}
		case 'set-role': {
			const r = need(role, '--role admin|editor|moderator');
			const userId = need(rest[0], '<userId>');
			await ctx.confirm(agentCopy('confirm_member_change', ctx.lang, { role: roleName(ctx, r), channel: channel.name, target: userId }));
			const res = await api.call('put_ChannelMemberUpdate', { path: { id: channel.id, userId }, body: { role: r } as never });
			ctx.print({ member: res }, () => ctx.t('done'));
			return;
		}
		case 'remove': {
			const userId = need(rest[0], '<userId>');
			await ctx.confirm(agentCopy('confirm_member_remove', ctx.lang, { channel: channel.name, target: userId }));
			const res = await api.call('delete_ChannelMemberRemove', { path: { id: channel.id, userId } });
			ctx.print({ removed: res }, () => ctx.t('done'));
			return;
		}
		case 'cancel-invite': {
			const inviteId = need(rest[0], '<inviteId>');
			await ctx.confirm(agentCopy('confirm_invite_cancel', ctx.lang, { channel: channel.name, target: inviteId }));
			const res = await api.call('delete_ChannelInviteCancel', { path: { id: channel.id, inviteId } });
			ctx.print({ cancelled: res }, () => ctx.t('done'));
			return;
		}
		default:
			throw new UsageError(`Unknown action ${action}`);
	}
}

export async function invites(ctx: Context): Promise<void> {
	const [action = 'list', inviteId] = ctx.args.positionals;
	ctx.args.done();
	const api = await ctx.api();
	const res = await api.call('get_MyChannelInvites');
	const all = res.data.invites;
	if (action === 'list') {
		ctx.print({ invites: all }, () =>
			table(
				[ctx.t('col_id'), ctx.t('col_role'), ctx.t('col_name')],
				all.map((i) => [i.id, roleName(ctx, i.role), i.channel.name]),
			),
		);
		return;
	}
	if (action !== 'accept' && action !== 'decline') throw new UsageError(`Unknown action ${action}`);
	const invite = all.find((i) => i.id === need(inviteId, '<inviteId>'));
	if (!invite) throw new CliError(2, ctx.t('invite_unknown', { id: inviteId! }));
	if (action === 'accept') {
		await ctx.confirm(agentCopy('confirm_invite_accept', ctx.lang, { channel: invite.channel.name, role: roleName(ctx, invite.role) }));
		ctx.print({ accepted: await api.call('post_ChannelInviteAccept', { path: { id: invite.id } }) }, () => ctx.t('done'));
		return;
	}
	await ctx.confirm(agentCopy('confirm_invite_decline', ctx.lang, { channel: invite.channel.name }));
	ctx.print({ declined: await api.call('post_ChannelInviteDecline', { path: { id: invite.id } }) }, () => ctx.t('done'));
}

export async function transfer(ctx: Context): Promise<void> {
	const [action = 'status', id] = ctx.args.positionals;
	const query = ctx.args.str('query');
	const side = ctx.args.oneOf('side', ['received', 'sent'] as const);
	const to = ctx.args.str('to');
	const typed = ctx.args.str('confirm-handle');
	const keepContactEmail = ctx.args.bool('keep-contact-email');
	ctx.args.done();
	const api = await ctx.api();
	const show = (data: unknown) => ctx.print(data, () => JSON.stringify(data, null, 2));
	switch (action) {
		case 'receivers': {
			const channel = await ctx.channel();
			return show({ receivers: await api.call('get_ChannelMoveReceivers', { path: { id: channel.id }, query: query ? { q: query } : {} }) });
		}
		case 'status': {
			const channel = await ctx.channel();
			return show({ state: await api.call('get_ChannelMoveStateFetch', { path: { id: channel.id } }) });
		}
		case 'offers':
			return show({ offers: await api.call('get_MyMoveOffers', { query: side ? { side } : {} }) });
		case 'get':
			return show({ offer: await api.call('get_MoveOfferFetch', { path: { id: need(id, '<offerId>') } }) });
		case 'offer': {
			const channel = await ctx.channel();
			const toUserId = need(to, '--to <userId>');
			// The person types the channel's handle, as Studio asks them to
			let confirmText = typed;
			if (!confirmText) {
				if (!ctx.io.interactive) throw new UsageError('Missing --confirm-handle <@handle>');
				confirmText = (await ctx.io.ask(ctx.t('type_handle', { handle: channel.handle ? `@${channel.handle}` : channel.name }))) ?? '';
			}
			await ctx.confirm(agentCopy('confirm_move_offer', ctx.lang, { channel: channel.name, target: toUserId }));
			return show({
				offer: await api.call('post_ChannelMoveOfferCreate', {
					path: { id: channel.id },
					body: { toUserId, confirm: confirmText, ...(keepContactEmail ? { keepContactEmail: true } : {}) } as never,
				}),
			});
		}
		case 'cancel':
		case 'accept':
		case 'decline': {
			const offerId = need(id, '<offerId>');
			const offer = await api.call('get_MoveOfferFetch', { path: { id: offerId } });
			const c = (offer as { data?: { channel?: { name?: string | null; handle?: string | null } } }).data?.channel;
			const channelName = c?.name ?? (c?.handle ? `@${c.handle}` : offerId);
			const key = action === 'cancel' ? 'confirm_move_cancel' : action === 'accept' ? 'confirm_move_accept' : 'confirm_move_decline';
			await ctx.confirm(agentCopy(key, ctx.lang, { channel: channelName }));
			const op = action === 'cancel' ? 'delete_MoveOfferCancel' : action === 'accept' ? 'post_MoveOfferAccept' : 'post_MoveOfferDecline';
			return show({ [action]: await api.call(op, { path: { id: offerId } }) });
		}
		default:
			throw new UsageError(`Unknown action ${action}`);
	}
}

export async function brandKit(ctx: Context): Promise<void> {
	const [action = 'get', assetId] = ctx.args.positionals;
	const body = action === 'update' ? await jsonFile(ctx, 'file') : null;
	ctx.args.done();
	const channel = await ctx.channel();
	const api = await ctx.api();
	const show = (data: unknown) => ctx.print(data, () => JSON.stringify(data, null, 2));
	switch (action) {
		case 'get':
			return show({ brandKit: await api.call('get_BrandKitGet', { channelId: channel.id }) });
		case 'update':
			return show({ brandKit: await api.call('put_BrandKitPut', { channelId: channel.id, body: body as never }) });
		case 'assets':
			return show({ assets: await api.call('get_StudioAssetsList', { channelId: channel.id }) });
		case 'asset':
			return show({ asset: await api.call('get_StudioAssetGet', { channelId: channel.id, path: { assetId: need(assetId, '<assetId>') } }) });
		case 'delete-asset':
			return show({ deleted: await api.call('delete_StudioAssetDelete', { channelId: channel.id, path: { assetId: need(assetId, '<assetId>') } }) });
		default:
			throw new UsageError(`Unknown action ${action}`);
	}
}

export async function defaults(ctx: Context): Promise<void> {
	const [action = 'list', id] = ctx.args.positionals;
	const template = action === 'create' || (action === 'update' && ctx.args.str('file') !== undefined) ? await jsonFile(ctx, 'file') : undefined;
	const name = ctx.args.str('name');
	const nameLocalized = localized(ctx.args.str('name-en'), ctx.args.str('name-ar'));
	const description = ctx.args.str('description');
	const isDefault = ctx.args.bool('default');
	const forChannel = ctx.channelFlag;
	ctx.args.done();
	const api = await ctx.api();
	const fields = {
		...(nameLocalized ? { nameLocalized } : {}),
		...(description !== undefined ? { description } : {}),
		...(forChannel ? { channelId: (await ctx.channel()).id } : {}),
		...(isDefault ? { isDefault: true } : {}),
	};
	const show = (data: unknown) => ctx.print(data, () => JSON.stringify(data, null, 2));
	switch (action) {
		case 'list':
			return show({ templates: await api.call('get_ListUploadDefaultsEndpoint') });
		case 'get':
			return show({ template: await api.call('get_GetUploadDefaultEndpoint', { path: { id: need(id, '<templateId>') } }) });
		case 'create':
			return show({ template: await api.call('post_CreateUploadDefaultEndpoint', { body: { name: need(name, '--name'), template, ...fields } as never }) });
		case 'update':
			return show({
				template: await api.call('put_UpdateUploadDefaultEndpoint', {
					path: { id: need(id, '<templateId>') },
					body: { ...(name ? { name } : {}), ...(template ? { template } : {}), ...fields } as never,
				}),
			});
		case 'delete':
			return show({ deleted: await api.call('delete_DeleteUploadDefaultEndpoint', { path: { id: need(id, '<templateId>') } }) });
		case 'set-default':
			return show({ template: await api.call('put_SetDefaultTemplateEndpoint', { path: { id: need(id, '<templateId>') } }) });
		default:
			throw new UsageError(`Unknown action ${action}`);
	}
}
