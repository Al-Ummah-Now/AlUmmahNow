/**
 * Channel collaborations on a video, on the command line (AUN-958, docs/features/collaborations.md): the
 * owner side's list (`videos collaborators`), the invited channel's answers and a channel's settings
 * (`collaborations`). Same rules as the MCP tools: accepting, withdrawing and removing are confirmed.
 */
import { agentCopy, COLLABORATION_AUDIENCES, COLLABORATION_ITEM_KINDS, editCollaborators, type CollaborationState, type CollaboratorsEdit } from '@al-ummah/shared-types';
import type { ApiClient } from '@al-ummah/api-client';
import { UsageError } from '../args';
import { CliError, table, type Context } from '../context';

function need<T>(value: T | undefined, what: string): T {
	if (value === undefined || value === '') throw new UsageError(`Missing ${what}`);
	return value;
}

const nameOf = (channel: { id: string; name: string; nameLocalized?: Record<string, string> }, ctx: Context) => channel.nameLocalized?.[ctx.lang] || channel.name || channel.id;
const stateOf = (ctx: Context, state: CollaborationState) => ctx.t(`collab_${state}`);

/** Channel ids as given; an @handle is looked up. */
const channelIds = (api: ApiClient, refs: readonly string[]) =>
	Promise.all(refs.map(async (ref) => (ref.startsWith('@') ? (await api.call('get_ChannelByHandleFetch', { path: { handle: ref.slice(1) } })).id : ref)));

/** `videos collaborators <action> <videoId> [channels]`; --kind stream for the recording of a live stream. */
export async function collaborators(ctx: Context): Promise<void> {
	const [action = 'list', videoId, ...channels] = ctx.args.positionals;
	const stream = ctx.args.oneOf('kind', COLLABORATION_ITEM_KINDS) === 'stream';
	const on = ctx.args.bool('on');
	const off = ctx.args.bool('off');
	const share = ctx.args.bool('share-analytics');
	ctx.args.done();
	if (!['list', 'invite', 'remove', 'analytics', 'order'].includes(action)) throw new UsageError(`Unknown action ${action}`);
	const path = { id: need(videoId, '<videoId>') };
	if (action === 'list' && channels.length) throw new UsageError('list takes one video');
	if (action !== 'list' && !channels.length) throw new UsageError('Missing <channel|@handle>');
	if ((action === 'remove' || action === 'analytics') && channels.length !== 1) throw new UsageError(`${action} takes one channel`);
	if (action === 'analytics' ? on === off : on || off) throw new UsageError(action === 'analytics' ? 'Give --on or --off' : '--on and --off go with analytics');
	if (share && action !== 'invite') throw new UsageError('--share-analytics goes with invite');

	const api = await ctx.api();
	const [ids, { data: now }] = await Promise.all([channelIds(api, channels), stream ? api.call('get_StreamCollaboratorsFetch', { path }) : api.call('get_VideoCollaboratorsFetch', { path })]);
	const rows = (list: typeof now.collaborators) =>
		table(
			[ctx.t('col_id'), ctx.t('col_name'), ctx.t('col_status'), ctx.t('col_sees_analytics')],
			list.map((row) => [row.channel.id, nameOf(row.channel, ctx), stateOf(ctx, row.state), ctx.t(row.analytics ? 'yes' : 'no')]),
		);
	if (action === 'list') return ctx.print(now, () => rows(now.collaborators));

	const edit: CollaboratorsEdit =
		action === 'invite'
			? { action, channelIds: ids, analytics: share }
			: action === 'order'
				? { action, channelIds: ids }
				: action === 'remove'
					? { action, channelId: ids[0]! }
					: { action: 'share_analytics', channelId: ids[0]!, analytics: on };
	const next = editCollaborators(now.collaborators, edit);
	if ('missing' in next) throw new CliError(2, ctx.t('collaborator_unknown', { id: next.missing }));
	if (action === 'remove') {
		const row = now.collaborators.find((r) => r.channel.id === ids[0] && (r.state === 'waiting' || r.state === 'accepted'))!;
		await ctx.confirm(agentCopy(row.state === 'waiting' ? 'confirm_collaborator_cancel' : 'confirm_collaborator_remove', ctx.lang, { channel: nameOf(row.channel, ctx) }));
	}
	const body = { revision: now.revision, collaborators: next.collaborators };
	const { data: saved } = await (stream ? api.call('put_StreamCollaboratorsUpdate', { path, body }) : api.call('put_VideoCollaboratorsUpdate', { path, body }));
	ctx.print(saved, () => [rows(saved.collaborators), ...saved.refused.map((r) => ctx.t('collaborator_refused', { id: channels[ids.indexOf(r.channelId)] ?? r.channelId }))].join('\n'));
	// What was asked for did not happen in full, and a script reads the exit code
	if (saved.refused.length) throw new CliError(1, ctx.t('collaborators_not_all'));
}

const date = (value: string | undefined) => {
	if (value !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new UsageError('--from and --to take YYYY-MM-DD');
	return value;
};

/** `collaborations …`: what other channels asked of this one, and its settings. */
export async function collaborations(ctx: Context): Promise<void> {
	const [action = 'invitations', id] = ctx.args.positionals;
	const show = (data: unknown) => ctx.print(data, () => JSON.stringify(data, null, 2));
	const path = () => ({ id: need(id, '<collaborationId>') });
	switch (action) {
		case 'invitations':
		case 'joined': {
			const cursor = ctx.args.str('cursor');
			ctx.args.done();
			const [api, channel] = await Promise.all([ctx.api(), ctx.channel()]);
			const { data } = await api.call('get_ChannelCollaborationsList', { path: { id: channel.id }, query: { view: action, ...(cursor ? { cursor } : {}) } });
			return ctx.print(data, () =>
				[
					table(
						[ctx.t('col_id'), ctx.t('col_channel'), ctx.t('col_status'), ctx.t('col_title')],
						data.items.map((row) => [row.id, nameOf(row.ownerChannel, ctx), stateOf(ctx, row.state), row.item ? row.item.titleLocalized?.[ctx.lang] || row.item.title : ctx.t('collab_no_item')]),
					),
					...(data.cursor ? [ctx.t('more_with_cursor', { cursor: data.cursor })] : []),
				].join('\n'),
			);
		}
		case 'get': {
			ctx.args.done();
			const at = path();
			return show((await (await ctx.api()).call('get_CollaborationFetch', { path: at })).data);
		}
		case 'preview': {
			ctx.args.done();
			const at = path();
			return show((await (await ctx.api()).call('get_CollaborationPreview', { path: at })).data);
		}
		case 'analytics': {
			const from = date(ctx.args.str('from'));
			const to = date(ctx.args.str('to'));
			const tz = ctx.args.str('tz');
			ctx.args.done();
			const at = path();
			return show((await (await ctx.api()).call('get_CollaborationAnalytics', { path: at, query: { ...(from ? { dateFrom: from } : {}), ...(to ? { dateTo: to } : {}), ...(tz ? { tz } : {}) } })).data);
		}
		case 'accept':
		case 'withdraw': {
			ctx.args.done();
			const at = path();
			const api = await ctx.api();
			const { data: row } = await api.call('get_CollaborationFetch', { path: at });
			const title = row.item && (row.item.titleLocalized?.[ctx.lang] || row.item.title);
			const text = {
				channel: nameOf(row.ownerChannel, ctx),
				own: nameOf(row.channel, ctx),
				video: title ? agentCopy('collaboration_video', ctx.lang, { title }) : agentCopy('collaboration_video_untitled', ctx.lang),
			};
			await ctx.confirm(agentCopy(action === 'accept' ? 'confirm_collaboration_accept' : 'confirm_collaboration_withdraw', ctx.lang, text));
			const { data } = await (action === 'accept' ? api.call('post_CollaborationAccept', { path: at }) : api.call('post_CollaborationWithdraw', { path: at }));
			return ctx.print(data, () => ctx.t('done'));
		}
		case 'decline': {
			const refuse = ctx.args.bool('refuse-channel');
			ctx.args.done();
			const at = path();
			const { data } = await (await ctx.api()).call('post_CollaborationDecline', { path: at, body: refuse ? { refuseChannel: true } : {} });
			return ctx.print(data, () => ctx.t('done'));
		}
		case 'settings': {
			const who = ctx.args.oneOf('who-can-invite', COLLABORATION_AUDIENCES);
			const tabs = ctx.args.oneOf('show-in-tabs', ['yes', 'no'] as const);
			const split = (name: string) => (ctx.args.str(name) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
			const [refuse, allow] = [split('refuse'), split('allow')];
			const cursor = ctx.args.str('cursor');
			ctx.args.done();
			const [api, channel] = await Promise.all([ctx.api(), ctx.channel()]);
			if (!who && !tabs && !refuse.length && !allow.length) return show((await api.call('get_CollaborationSettingsFetch', { path: { id: channel.id }, query: cursor ? { refusedCursor: cursor } : {} })).data);
			const [refuseChannels, allowChannels] = await Promise.all([channelIds(api, refuse), channelIds(api, allow)]);
			const body = { ...(who ? { whoCanInvite: who } : {}), ...(tabs ? { showInTabs: tabs === 'yes' } : {}), ...(refuse.length ? { refuseChannels } : {}), ...(allow.length ? { allowChannels } : {}) };
			const { data } = await api.call('put_CollaborationSettingsUpdate', { path: { id: channel.id }, body });
			return ctx.print(data, () => ctx.t('done'));
		}
		default:
			throw new UsageError(`Unknown action ${action}`);
	}
}
