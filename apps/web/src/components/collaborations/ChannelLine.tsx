'use client';

import type { CreditChannel } from '@/lib/collaborations/credit';
import { ChannelPicture } from './ChannelPicture';

/** A channel's picture with a sentence around its name ("{channel} invited you"); two lines at most, because the name is what the person decides on. */
export function ChannelLine({ channel, template }: { channel: CreditChannel; template: string }) {
  const [before, after = ''] = template.split('{channel}');
  return (
    <p className="flex min-w-0 items-center gap-2 text-sm text-foreground" data-testid="collab-channel-line">
      <ChannelPicture channel={channel} size={28} />
      <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{before}<bdi className="font-medium">{channel.name}</bdi>{after}</span>
    </p>
  );
}
