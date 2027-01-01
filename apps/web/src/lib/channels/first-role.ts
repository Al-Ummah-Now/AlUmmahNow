import type { ChannelRole } from '@al-ummah/shared-types';
import { SessionManager } from '@/lib/auth/session-manager';
import { getChannelRole } from '@/lib/channel-utils';
import { MAX_CACHED_CHANNELS } from './session-cache';

/**
 * The member's role on a channel, for the first paint only. From the session cookie, which the account
 * menu keeps up to date; the live list is asked only when the cookie is full and may have left this one out.
 */
export async function firstPaintRole(channelId: string): Promise<ChannelRole | undefined> {
  const channels = (await SessionManager.getActiveSession())?.availableChannels ?? [];
  const role = channels.find((c) => c.id === channelId)?.role;
  if (role || channels.length < MAX_CACHED_CHANNELS) return role;
  return (await getChannelRole(channelId)) ?? undefined;
}
