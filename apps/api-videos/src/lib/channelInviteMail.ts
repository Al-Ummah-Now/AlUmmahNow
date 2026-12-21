/**
 * Email notifications for channel team invitations sent by email: api-videos queues
 * `{ v: 1, kind: 'channel_invite', inviteId }` on CONTACT_MAIL_QUEUE, and admin-api's
 * contact-mail consumer reads the live invitation here before sending so a cancelled,
 * accepted or expired invitation is never emailed.
 */
import {
	localizedDisplayNames,
	resolveDisplayName,
	type ChannelInviteMail,
	type ChannelInviteMailJob,
	type NameFields,
} from '@al-ummah/shared-types';
import { AdminError } from './admin/service';
import { readInvite } from './channelTeam';
import { logger } from './logger';
import R2Repository from './r2Repo';

type Row = Record<string, any>;

interface MailReadEnv {
	SEARCH_DB?: unknown;
	profiles: R2Bucket;
	channels: R2Bucket;
}

/** Queues the invite email on CONTACT_MAIL_QUEUE. Never throws: the invitation stands even if mail queueing fails. */
export async function queueInviteMail(env: object, inviteId: string): Promise<void> {
	const queue = (env as { CONTACT_MAIL_QUEUE?: { send(message: unknown, opts?: unknown): Promise<unknown> } }).CONTACT_MAIL_QUEUE;
	if (!queue) {
		logger.debug('[ChannelInviteMail] CONTACT_MAIL_QUEUE is not bound; skipping invite email', { inviteId });
		return;
	}
	const job: ChannelInviteMailJob = { v: 1, kind: 'channel_invite', inviteId };
	try {
		await queue.send(job, { contentType: 'json' });
	} catch (error) {
		logger.error('[ChannelInviteMail] Could not queue invite email', {
			inviteId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Live details of a pending email channel invitation; 404 nothing_to_send if no longer open or missing. */
export async function readInviteMail(env: MailReadEnv, inviteId: string, now = Date.now()): Promise<ChannelInviteMail> {
	const gone = () => new AdminError(404, 'nothing_to_send');
	if (!env.SEARCH_DB || !inviteId) throw gone();
	const invite = await readInvite(env.SEARCH_DB as D1Database, inviteId);
	if (!invite || !invite.by_email || !invite.invitee_email || invite.status !== 'pending' || Date.parse(invite.expires_at) <= now) {
		throw gone();
	}
	const channel = await new R2Repository<Row>(env.channels).getObject(invite.channel_id);
	if (!channel || channel.isDeleted) throw gone();

	let inviterName: string | null = null;
	let inviterLocalized: Record<string, string> | undefined;
	if (invite.invited_by) {
		const profile = await new R2Repository<Row>(env.profiles).getObject(invite.invited_by).catch(() => null);
		if (profile && !profile.isDeleted) {
			inviterName = resolveDisplayName(profile as NameFields) || null;
			const loc = localizedDisplayNames(profile as NameFields);
			if (Object.keys(loc).length) inviterLocalized = loc;
		}
	}

	return {
		inviteId: invite.id,
		to: invite.invitee_email,
		role: invite.role,
		expiresAt: invite.expires_at,
		channel: {
			id: channel.id,
			name: typeof channel.name === 'string' && channel.name.trim() ? channel.name.trim() : null,
			...(channel.nameLocalized ? { nameLocalized: channel.nameLocalized } : {}),
		},
		inviter: {
			name: inviterName,
			...(inviterLocalized ? { nameLocalized: inviterLocalized } : {}),
		},
	};
}
