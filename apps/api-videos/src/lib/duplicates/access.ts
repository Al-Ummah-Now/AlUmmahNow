import { can, channelRoleOf, type ChannelRole } from '@al-ummah/shared-types';
import { loadChannelRecord, type ChannelAccessEnv } from '../channelAccess';

export async function readDuplicateChannel(env: ChannelAccessEnv, channelId: string) {
  const channel = await loadChannelRecord(env, channelId);
  if (!channel || channel.isDeleted || channel.isSuspended || (channel as { isHidden?: boolean }).isHidden) return null;
  return channel as typeof channel & { name?: string; nameLocalized?: Record<string, string> };
}

export async function duplicateChannelRole(env: ChannelAccessEnv, channelId: string, actorId: string): Promise<ChannelRole | null> {
  return channelRoleOf(await readDuplicateChannel(env, channelId), actorId);
}

export function roleHasStudioDuplicates(role: ChannelRole | null): boolean {
  return can(role, 'video.view_private') || can(role, 'playlist.manage');
}

export async function managedDuplicateChannelPage(db: D1Database, actorId: string, after = '', limit = 30): Promise<string[]> {
  const rows = await db.prepare(`
    SELECT id FROM content_ownership
    WHERE kind = 'channel' AND owner_id = ? AND id > ? AND is_deleted = 0 AND is_hidden = 0 AND is_suspended = 0
    UNION
    SELECT a.channel_id FROM channel_access a
    JOIN content_ownership o ON o.kind = 'channel' AND o.id = a.channel_id
    WHERE a.user_id = ? AND a.channel_id > ? AND a.role IN ('owner', 'admin', 'editor')
      AND o.is_deleted = 0 AND o.is_hidden = 0 AND o.is_suspended = 0
    ORDER BY 1 LIMIT ?
  `).bind(actorId, after, actorId, after, limit).all<{ id: string }>();
  return rows.results.map(({ id }) => id);
}

export async function hasManagedDuplicateChannel(env: ChannelAccessEnv, db: D1Database, actorId: string): Promise<boolean> {
  let cursor = '';
  for (;;) {
    const channels = await managedDuplicateChannelPage(db, actorId, cursor);
    for (const channel of channels) {
      if (roleHasStudioDuplicates(await duplicateChannelRole(env, channel, actorId))) return true;
    }
    if (channels.length < 30) return false;
    cursor = channels[channels.length - 1];
  }
}
