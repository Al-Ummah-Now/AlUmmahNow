/**
 * Channel names for items that carry only a channel id (or the default name copied at upload):
 * each distinct channel is read once from the channels bucket and every item gets `channelName`
 * and `channelNameLocalized` (lib/channelName.ts), so pages show the name in their own language.
 */
import R2Repository from './r2Repo';
import { logger } from './logger';
import { isChannelVisibleTo, type VisibleChannelFields } from './channelAbout';
import { channelNameFields, type ChannelNameFields, type NamedChannel } from './channelName';

/** Each distinct channel, read once; one that is missing or unreadable has no entry. */
async function channelsByIds<T extends NamedChannel>(channels: R2Bucket | undefined, ids: Iterable<string | null | undefined>, onReadFailure?: () => void): Promise<Map<string, T>> {
  const out = new Map<string, T>();
  const unique = [...new Set([...ids].filter((id): id is string => !!id))];
  if (!channels || unique.length === 0) return out;
  const repo = new R2Repository<T>(channels);
  await Promise.all(
    unique.map(async (id) => {
      try {
        const channel = await repo.getObject(id, { logLevel: 'warn' });
        if (channel) out.set(id, channel);
      } catch (error) {
        onReadFailure?.();
        logger.warn('[ChannelNames] Channel read failed', { channelId: id, error: error instanceof Error ? error.message : String(error) });
      }
    }),
  );
  return out;
}

/** Names per channel id; a channel that is missing or unreadable has no entry. */
export async function channelNamesByIds(channels: R2Bucket | undefined, ids: Iterable<string | null | undefined>, onReadFailure?: () => void): Promise<Map<string, ChannelNameFields>> {
  const found = await channelsByIds<NamedChannel>(channels, ids, onReadFailure);
  return new Map([...found].map(([id, channel]) => [id, channelNameFields(channel)]));
}

/** Like channelNamesByIds, without the channels this viewer may not open: deleted, hidden, suspended, or another's private one. */
export async function visibleChannelNamesByIds(channels: R2Bucket | undefined, ids: Iterable<string | null | undefined>, viewerId: string | null | undefined): Promise<Map<string, ChannelNameFields>> {
  const found = await channelsByIds<NamedChannel & VisibleChannelFields & { isSuspended?: boolean }>(channels, ids);
  return new Map([...found]
    .filter(([, channel]) => isChannelVisibleTo(channel, viewerId) && channel.isSuspended !== true)
    .map(([id, channel]) => [id, channelNameFields(channel)]));
}

/** The items with their channel's names (an item whose channel is unknown keeps its own `channelName`). */
export async function withChannelNames<T extends { channelId?: string | null; channelName?: string }>(
  channels: R2Bucket | undefined,
  items: T[],
): Promise<Array<T & Partial<ChannelNameFields>>> {
  const names = await channelNamesByIds(channels, items.map((item) => item.channelId));
  return items.map((item) => {
    const named = item.channelId ? names.get(item.channelId) : undefined;
    return named ? { ...item, ...named } : item;
  });
}
