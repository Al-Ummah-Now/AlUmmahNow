'use client';

import { useState } from 'react';
import Image from 'next/image';
import { avatarInitial } from '@/lib/avatar-initial';
import type { CreditChannel } from '@/lib/collaborations/credit';
import { cn } from '@/lib/utils';

/** A channel's round picture, or its first letter when there is none or it fails to load. */
export function ChannelPicture({ channel, size, covered = 0, className }: { channel: Pick<CreditChannel, 'name' | 'handle' | 'avatarUrl'>; size: number; /** Pixels at the start that another picture lies over: the letter stands in the rest */ covered?: number; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  const shown = channel.avatarUrl && channel.avatarUrl !== failed ? channel.avatarUrl : null;
  return (
    <span aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * (covered ? 0.46 : 0.42)), paddingInlineStart: shown || !covered ? undefined : covered }}
      className={cn('relative grid shrink-0 place-items-center overflow-hidden rounded-full bg-[var(--aun-btn-filled-bg)] font-semibold leading-none text-[var(--aun-btn-filled-fg)]', className)}>
      {shown ? <Image src={shown} alt="" fill sizes={`${size}px`} className="object-cover" onError={() => setFailed(shown)} /> : avatarInitial(channel.name, channel.handle)}
    </span>
  );
}
