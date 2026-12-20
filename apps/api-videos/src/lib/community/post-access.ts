import type { Context } from 'hono';
import { apiError } from '../api-error';
import { can, channelRoleOf, type Channel } from '@al-ummah/shared-types';
import { getChannelObject } from '../../endpoints/community/post-comment-helpers';
import { CHANNEL_SUSPENDED_CODE } from '../../middleware/auth';
import { channelSuspendedError } from '../brand';

export async function communityPostAccess(env: { channels: R2Bucket }, channelId: string, userId: string) {
  const object = await getChannelObject(env.channels, channelId);
  if (!object) return { ok: false, status: 404, body: { error: 'Channel not found' } } as const;
  const channel = await object.json<Channel & { isDeleted?: boolean }>();
  if (!can(channelRoleOf(channel as never, userId), 'post.manage')) {
    return { ok: false, status: 403, body: { error: 'You cannot post on this channel' } } as const;
  }
  if (channel.isSuspended || channel.isDeleted) {
    return { ok: false, status: 403, code: CHANNEL_SUSPENDED_CODE, body: { error: channelSuspendedError(env) } } as const;
  }
  return { ok: true, channel } as const;
}

type PostAccessDenial = Extract<Awaited<ReturnType<typeof communityPostAccess>>, { ok: false }>;

export function postAccessError(c: Context<any, any, any>, access: PostAccessDenial) {
  if ('code' in access && access.code) return apiError(c, access.status, access.code, access.body);
  return c.json(access.body, access.status);
}
