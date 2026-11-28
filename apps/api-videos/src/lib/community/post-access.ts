import { can, channelRoleOf, type Channel } from '@al-ummah/shared-types';
import { getChannelObject } from '../../endpoints/community/post-comment-helpers';
import { CHANNEL_SUSPENDED_CODE } from '../../middleware/auth';

export async function communityPostAccess(bucket: R2Bucket, channelId: string, userId: string) {
  const object = await getChannelObject(bucket, channelId);
  if (!object) return { status: 404, body: { error: 'Channel not found' } } as const;
  const channel = await object.json<Channel & { isDeleted?: boolean }>();
  if (!can(channelRoleOf(channel as never, userId), 'post.manage')) {
    return { status: 403, body: { error: 'You cannot post on this channel' } } as const;
  }
  if (channel.isSuspended || channel.isDeleted) {
    return { status: 403, body: { success: false, code: CHANNEL_SUSPENDED_CODE, error: 'This channel is suspended on Al Ummah Now videos' } } as const;
  }
  return { channel } as const;
}
