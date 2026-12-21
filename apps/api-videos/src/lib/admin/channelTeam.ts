/**
 * Admin channel team management (admin-web /channels/:id → admin-api /api/content/channels/:id/team* →
 * api-videos /internal/admin/channels/:id/team*): lets site admins with `channels:manage` view a
 * channel's team, add or promote channel admins / editors / moderators directly, remove members, and
 * cancel pending invitations. Uses the exact same R2 conditional put, D1 channel_access sync, live key
 * rotation, team activity log, and notifications as Studio's ChannelTeam endpoints.
 */
import {
	can,
	channelMembersOf,
	isChannelMemberRole,
	resolveDisplayName,
	type AdminChannelMemberView,
	type AdminChannelTeamView,
	type ChannelInviteView,
	type ChannelMember,
	type ChannelMemberRole,
	type NameFields,
	type SearchDb,
} from '@al-ummah/shared-types';
import type { ChannelType } from '../../endpoints/channel/channelMembers';
import { channelParams } from '../channelName';
import {
	cancelInvitesSentBy,
	cancelInvitesTo,
	closeInvite,
	inviteAuditTarget,
	notifyTeam,
	pendingChannelInvites,
	readInvite,
	recordTeamActivity,
	rotateChannelLiveKeys,
	stampMemberChanges,
	teamSeatLimit,
} from '../channelTeam';
import { readBan } from './bans';
import type { AdminEnv } from './directory';
import { AdminError } from './service';
import R2Repository from '../r2Repo';

type Ctx = { waitUntil(p: Promise<unknown>): void } | undefined;
type ProfileRow = Record<string, unknown>;

async function loadProfile(env: AdminEnv, userId: string): Promise<{ displayName: string | null; email: string | null; avatarUrl: string | null; exists: boolean }> {
	try {
		const obj = await env.profiles.get(userId);
		if (!obj) return { displayName: null, email: null, avatarUrl: null, exists: false };
		const p = await obj.json<ProfileRow>();
		if (p.isDeleted || p.erasedAt) return { displayName: null, email: null, avatarUrl: null, exists: false };
		const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
		return {
			displayName: resolveDisplayName(p as NameFields) || null,
			email: str(p.email),
			avatarUrl: str(p.avatarUrl) ?? str(p.photoUrl),
			exists: true,
		};
	} catch {
		return { displayName: null, email: null, avatarUrl: null, exists: false };
	}
}

async function loadLiveChannel(env: AdminEnv, channelId: string): Promise<ChannelType> {
	const channel = await new R2Repository<ChannelType>(env.channels).getObject(channelId);
	if (!channel || channel.isDeleted) throw new AdminError(404, 'channel_not_found', 'Channel not found');
	return channel;
}

export async function adminChannelTeam(env: AdminEnv, channelId: string): Promise<AdminChannelTeamView> {
	const channel = await loadLiveChannel(env, channelId);
	const all: Array<{ userId: string; role: AdminChannelMemberView['role']; addedAt: string | null }> = [
		{ userId: channel.userId, role: 'owner', addedAt: null },
		...channelMembersOf(channel).map((m) => ({ userId: m.userId, role: m.role, addedAt: m.addedAt || null })),
	];
	const members: AdminChannelMemberView[] = await Promise.all(
		all.map(async (m) => {
			const profile = await loadProfile(env, m.userId);
			return {
				userId: m.userId,
				role: m.role,
				displayName: profile.displayName,
				email: profile.email,
				avatarUrl: profile.avatarUrl,
				addedAt: m.addedAt,
			};
		}),
	);

	const db = env.SEARCH_DB as D1Database | undefined;
	const inviteRows = db ? await pendingChannelInvites(db, channel.id) : [];
	const invites: ChannelInviteView[] = await Promise.all(
		inviteRows.map(async (row) => {
			const profile = row.invitee_user_id ? await loadProfile(env, row.invitee_user_id) : null;
			return {
				id: row.id,
				role: row.role,
				...(row.invitee_user_id ? { inviteeUserId: row.invitee_user_id } : {}),
				...(profile?.displayName ? { inviteeName: profile.displayName } : {}),
				...(profile?.avatarUrl ? { inviteeAvatarUrl: profile.avatarUrl } : {}),
				...(row.invitee_email ? { inviteeEmail: row.invitee_email } : {}),
				invitedBy: row.invited_by,
				createdAt: row.created_at,
				expiresAt: row.expires_at,
			};
		}),
	);

	return { members, invites, maxMembers: teamSeatLimit(channel.userId) };
}

type RejectReason = { status: 400 | 404 | 409; code: string; message: string };

export async function adminAddChannelMember(
	env: AdminEnv,
	ctx: Ctx,
	channelId: string,
	actorId: string,
	userId: string,
	role: ChannelMemberRole,
): Promise<AdminChannelTeamView> {
	if (!isChannelMemberRole(role)) throw new AdminError(400, 'invalid_role', 'Choose admin, editor, or moderator');
	const profile = await loadProfile(env, userId);
	if (!profile.exists) throw new AdminError(404, 'user_not_found', 'User profile not found');
	if (env.SEARCH_DB && (await readBan(env.SEARCH_DB as SearchDb, userId))) {
		throw new AdminError(409, 'user_banned', 'Banned users cannot be added to a channel team');
	}

	let previousRole: ChannelMemberRole | null = null;
	const repository = new R2Repository<ChannelType>(env.channels);
	const { data: channel, rejected } = await repository.updateObjectOrReject<RejectReason>(channelId, (fresh) => {
		if (fresh.isDeleted) return { reject: { status: 404, code: 'channel_not_found', message: 'Channel not found' } };
		if (fresh.userId === userId) return { reject: { status: 409, code: 'cannot_edit_owner', message: 'The owner already has every permission' } };
		const before = channelMembersOf(fresh);
		const existing = before.find((m) => m.userId === userId);
		const now = new Date().toISOString();
		let next: ChannelMember[];
		if (existing) {
			previousRole = existing.role;
			if (existing.role === role) return false;
			next = before.map((m) => (m.userId === userId ? { ...m, role, updatedAt: now } : m));
		} else {
			previousRole = null;
			if (before.length >= teamSeatLimit(fresh.userId)) {
				return { reject: { status: 409, code: 'member_limit', message: "This channel's team is full" } };
			}
			next = [...before, { userId, role, addedBy: actorId, addedAt: now }];
		}
		stampMemberChanges(fresh as never, before, next);
		fresh.members = next;
		fresh.dateModified = now;
		return true;
	});
	if (rejected) throw new AdminError(rejected.status, rejected.code, rejected.message);
	if (!channel) throw new AdminError(404, 'channel_not_found', 'Channel not found');

	const db = env.SEARCH_DB as D1Database | undefined;
	if (db) await cancelInvitesTo(db, channelId, userId);

	if (previousRole === null) {
		await recordTeamActivity(env as never, ctx, [{ channelId, actorId, action: 'member_added', targetUserId: userId, newRole: role }]);
		await notifyTeam(env as never, userId, actorId, {
			notificationKey: 'channelRoleChanged',
			params: { ...channelParams('channel', channel), role },
			actionUrl: `/studio/${channelId}`,
			entityId: channelId,
		});
	} else if (previousRole !== role) {
		if (db && can(previousRole, 'members.manage') && !can(role, 'members.manage')) {
			const cancelled = await cancelInvitesSentBy(db, channelId, userId);
			if (cancelled.length) {
				await recordTeamActivity(env as never, ctx, cancelled.map((row) => ({ channelId, actorId, action: 'invite_cancelled' as const, targetUserId: inviteAuditTarget(row), newRole: row.role })));
			}
		}
		if (can(previousRole, 'live.manage') && !can(role, 'live.manage')) {
			const ended = await rotateChannelLiveKeys(env as never, channelId);
			if (ended) await recordTeamActivity(env as never, ctx, [{ channelId, actorId, action: 'stream_key_rotated', targetUserId: userId }]);
		}
		await recordTeamActivity(env as never, ctx, [{ channelId, actorId, action: 'role_changed', targetUserId: userId, oldRole: previousRole, newRole: role }]);
		await notifyTeam(env as never, userId, actorId, {
			notificationKey: 'channelRoleChanged',
			params: { ...channelParams('channel', channel), role },
			actionUrl: `/studio/${channelId}`,
			entityId: channelId,
		});
	}

	return adminChannelTeam(env, channelId);
}

export async function adminUpdateChannelMemberRole(
	env: AdminEnv,
	ctx: Ctx,
	channelId: string,
	actorId: string,
	userId: string,
	role: ChannelMemberRole,
): Promise<AdminChannelTeamView> {
	if (!isChannelMemberRole(role)) throw new AdminError(400, 'invalid_role', 'Choose admin, editor, or moderator');
	let previousRole: ChannelMemberRole | null = null;
	const repository = new R2Repository<ChannelType>(env.channels);
	const { data: channel, rejected } = await repository.updateObjectOrReject<RejectReason>(channelId, (fresh) => {
		if (fresh.isDeleted) return { reject: { status: 404, code: 'channel_not_found', message: 'Channel not found' } };
		if (fresh.userId === userId) return { reject: { status: 409, code: 'cannot_edit_owner', message: 'The owner role cannot be changed here' } };
		const before = channelMembersOf(fresh);
		const existing = before.find((m) => m.userId === userId);
		if (!existing) return { reject: { status: 404, code: 'member_not_found', message: 'This person is not on the channel team' } };
		previousRole = existing.role;
		if (existing.role === role) return false;
		const now = new Date().toISOString();
		const next = before.map((m) => (m.userId === userId ? { ...m, role, updatedAt: now } : m));
		stampMemberChanges(fresh as never, before, next);
		fresh.members = next;
		fresh.dateModified = now;
		return true;
	});
	if (rejected) throw new AdminError(rejected.status, rejected.code, rejected.message);
	if (!channel) throw new AdminError(404, 'channel_not_found', 'Channel not found');

	if (previousRole && previousRole !== role) {
		const db = env.SEARCH_DB as D1Database | undefined;
		if (db && can(previousRole, 'members.manage') && !can(role, 'members.manage')) {
			const cancelled = await cancelInvitesSentBy(db, channelId, userId);
			if (cancelled.length) {
				await recordTeamActivity(env as never, ctx, cancelled.map((row) => ({ channelId, actorId, action: 'invite_cancelled' as const, targetUserId: inviteAuditTarget(row), newRole: row.role })));
			}
		}
		if (can(previousRole, 'live.manage') && !can(role, 'live.manage')) {
			const ended = await rotateChannelLiveKeys(env as never, channelId);
			if (ended) await recordTeamActivity(env as never, ctx, [{ channelId, actorId, action: 'stream_key_rotated', targetUserId: userId }]);
		}
		await recordTeamActivity(env as never, ctx, [{ channelId, actorId, action: 'role_changed', targetUserId: userId, oldRole: previousRole, newRole: role }]);
		await notifyTeam(env as never, userId, actorId, {
			notificationKey: 'channelRoleChanged',
			params: { ...channelParams('channel', channel), role },
			actionUrl: `/studio/${channelId}`,
			entityId: channelId,
		});
	}

	return adminChannelTeam(env, channelId);
}

export async function adminRemoveChannelMember(
	env: AdminEnv,
	ctx: Ctx,
	channelId: string,
	actorId: string,
	userId: string,
): Promise<AdminChannelTeamView> {
	let removedRole: ChannelMemberRole | null = null;
	const repository = new R2Repository<ChannelType>(env.channels);
	const { data: channel, rejected } = await repository.updateObjectOrReject<RejectReason>(channelId, (fresh) => {
		if (fresh.isDeleted) return { reject: { status: 404, code: 'channel_not_found', message: 'Channel not found' } };
		if (fresh.userId === userId) return { reject: { status: 409, code: 'cannot_edit_owner', message: 'The channel owner cannot be removed' } };
		const before = channelMembersOf(fresh);
		const existing = before.find((m) => m.userId === userId);
		if (!existing) return { reject: { status: 404, code: 'member_not_found', message: 'This person is not on the channel team' } };
		removedRole = existing.role;
		const next = before.filter((m) => m.userId !== userId);
		stampMemberChanges(fresh as never, before, next);
		fresh.members = next;
		fresh.dateModified = new Date().toISOString();
		return true;
	});
	if (rejected) throw new AdminError(rejected.status, rejected.code, rejected.message);
	if (!channel) throw new AdminError(404, 'channel_not_found', 'Channel not found');

	const db = env.SEARCH_DB as D1Database | undefined;
	if (db) {
		const cancelled = await cancelInvitesSentBy(db, channelId, userId);
		if (cancelled.length) {
			await recordTeamActivity(env as never, ctx, cancelled.map((row) => ({ channelId, actorId, action: 'invite_cancelled' as const, targetUserId: inviteAuditTarget(row), newRole: row.role })));
		}
	}
	if (removedRole && can(removedRole, 'live.manage')) {
		const ended = await rotateChannelLiveKeys(env as never, channelId);
		if (ended) await recordTeamActivity(env as never, ctx, [{ channelId, actorId, action: 'stream_key_rotated', targetUserId: userId }]);
	}
	if (removedRole) {
		await recordTeamActivity(env as never, ctx, [{ channelId, actorId, action: 'member_removed', targetUserId: userId, oldRole: removedRole }]);
		await notifyTeam(env as never, userId, actorId, {
			notificationKey: 'channelMemberRemoved',
			params: { ...channelParams('channel', channel) },
			actionUrl: `/channels/${channelId}`,
			entityId: channelId,
		});
	}

	return adminChannelTeam(env, channelId);
}

export async function adminCancelChannelInvite(
	env: AdminEnv,
	ctx: Ctx,
	channelId: string,
	actorId: string,
	inviteId: string,
): Promise<AdminChannelTeamView> {
	await loadLiveChannel(env, channelId);
	const db = env.SEARCH_DB as D1Database | undefined;
	if (!db) throw new AdminError(503 as never, 'unavailable', 'Invitations are not available');
	const invite = await readInvite(db, inviteId);
	if (!invite || invite.channel_id !== channelId || (invite.status !== 'pending' && invite.status !== 'claimed')) {
		throw new AdminError(404, 'invite_not_found', 'This invitation is no longer open');
	}
	if (await closeInvite(db, invite.id, 'cancelled')) {
		await recordTeamActivity(env as never, ctx, [{ channelId, actorId, action: 'invite_cancelled', targetUserId: inviteAuditTarget(invite), newRole: invite.role }]);
	}
	return adminChannelTeam(env, channelId);
}
