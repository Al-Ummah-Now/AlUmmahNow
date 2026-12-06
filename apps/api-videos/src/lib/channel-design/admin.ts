/**
 * Channel design in the videos admin (wiki AUN-CHANNEL-DESIGN §14.4): the Design panel's read and the
 * reset to the platform default, which tells the owner in the app. admin-api checks the permission
 * (content:moderate) and writes the audit entry (channel-design:reset).
 */
import { CHANNEL_DESIGN_RESET_REASON, type ChannelDesignAdminView, type ChannelDesignReset } from '@al-ummah/shared-types';
import { notifyTeam } from '../channelTeam';
import { channelParams } from '../channelName';
import { logger } from '../logger';
import { adminDesignView, ChannelDesignAccessError, resetChannelDesign, type DesignEnv } from './service';

export class ChannelDesignAdminError extends Error {
	constructor(readonly status: 400 | 404, readonly code: string) {
		super(code);
		this.name = 'ChannelDesignAdminError';
	}
}

export async function designPanel(env: DesignEnv, channelId: string): Promise<ChannelDesignAdminView> {
	const view = await adminDesignView(env, channelId);
	if (!view) throw new ChannelDesignAdminError(404, 'channel_not_found');
	return view;
}

export function resetReason(raw: unknown): string {
	const reason = typeof raw === 'string' ? raw.trim() : '';
	if (reason.length < CHANNEL_DESIGN_RESET_REASON.min || reason.length > CHANNEL_DESIGN_RESET_REASON.max) throw new ChannelDesignAdminError(400, 'invalid_reason');
	return reason;
}

/** Reset, then the owner's notice (a notice that fails never undoes the reset). */
export async function resetDesign(env: DesignEnv, channelId: string, actorId: string, rawReason: unknown): Promise<{ reset: ChannelDesignReset | null }> {
	const reason = resetReason(rawReason);
	let out;
	try {
		out = await resetChannelDesign(env, channelId, actorId, reason);
	} catch (error) {
		if (error instanceof ChannelDesignAccessError && error.status === 404) throw new ChannelDesignAdminError(404, 'channel_not_found');
		throw error;
	}
	if (out.reset) {
		try {
			await notifyTeam(env as never, out.channel.userId, actorId, {
				notificationKey: 'channelDesignResetByTeam',
				params: { ...channelParams('channel', out.channel as never), reason },
				actionUrl: `/studio/${channelId}/customisation/design`,
				entityId: channelId,
				dedupeKey: `design-reset:${channelId}:${out.reset.at}`,
			});
		} catch (error) {
			logger.warn('[ChannelDesign] Reset notice failed', { channelId, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return { reset: out.reset };
}
