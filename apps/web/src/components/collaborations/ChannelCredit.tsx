'use client';

import { moreChannels } from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { creditChannels, joinWord, type CreditChannel, type CreditedVideo } from '@/lib/collaborations/credit';
import { cn } from '@/lib/utils';
import { ChannelPicture } from './ChannelPicture';
import { collaborationTexts } from './strings';

const STACK_MAX = 3;
/** How much of each next picture lies behind the one before it: little enough to recognise a picture or read a letter */
const OVERLAP = 0.3;

/**
 * The channels' pictures, the owner in front, each next one tucked behind it. Logical margins, so the
 * stack runs from the reading side in both languages. `surface` is what shows between the circles.
 */
export function ChannelStack({ channels, size, max = STACK_MAX, surface = 'var(--fanous-color-surface)', className }: { channels: readonly CreditChannel[]; size: number; max?: number; surface?: string; className?: string }) {
  const shown = channels.slice(0, max);
  const ring = size >= 32 ? 2 : 1.5;
  const covered = Math.round(size * OVERLAP);
  return (
    <span aria-hidden="true" className={cn('flex shrink-0 items-center', className)} data-testid="channel-stack">
      {shown.map((channel, index) => (
        <span key={channel.id ?? index} className="relative rounded-full" style={{ zIndex: shown.length - index, marginInlineStart: index ? -covered : 0, boxShadow: `0 0 0 ${ring}px ${surface}` }}>
          <ChannelPicture channel={channel} size={size} covered={index ? covered : 0} />
        </span>
      ))}
    </span>
  );
}

/** The owner's name and how many follow. Only the name is ever cut. */
function OwnerAndMore({ owner, others, lang, className, ...rest }: { owner: string; others: number; lang: string; className?: string; 'aria-hidden'?: boolean }) {
  return <span {...rest} className={cn('credit-names', className)}><span className="credit-name"><bdi>{owner}</bdi></span>{' '}<span className="whitespace-nowrap">{moreChannels(others, lang)}</span></span>;
}

/**
 * "A", "A and B" or "A and 3 more" on one line. Two names show only when both fit whole; else it says
 * "A and 1 more". The stylesheet decides (.credit-two, theme/system.css), so a card needs no script, and a
 * screen reader always gets both names.
 */
export function ChannelNames(props: { channels: readonly CreditChannel[]; className?: string }) {
  return <ChannelNamesIn {...props} lang={useLanguage().lang} />;
}

/** The same for a page that knows its language and has no site around it (embeds) */
export function ChannelNamesIn({ channels, lang, className }: { channels: readonly CreditChannel[]; lang: string; className?: string }) {
  const [owner, second] = channels;
  if (!owner) return null;
  if (!second) return <span dir="auto" className={cn('own-dir block truncate', className)}>{owner.name}</span>;
  const and = collaborationTexts(lang).and;
  return (
    <span className={cn('block min-w-0', className)} data-testid="channel-names">
      {channels.length > 2 ? <OwnerAndMore owner={owner.name} others={channels.length - 1} lang={lang} /> : (
        <span className="credit-two">
          <span className="credit-fit">
            <span className="credit-both"><bdi>{owner.name}</bdi> {joinWord(and, second.name)}<bdi>{second.name}</bdi></span>
            <OwnerAndMore aria-hidden owner={owner.name} others={1} lang={lang} className="credit-short" />
          </span>
        </span>
      )}
    </span>
  );
}

/** The channel line of a card. Small pictures come only with collaborators, and only where the card has room for them. */
export function CardCredit({ video, lang, className = 'text-sm' }: { video: CreditedVideo; lang: string; className?: string }) {
  const channels = creditChannels(video, lang);
  if (channels.length < 2) return <p dir="auto" className={cn('own-dir truncate', className)}>{channels[0].name}</p>;
  return (
    <p className={cn('flex min-w-0 items-center gap-1.5', className)} data-testid="card-credit">
      <ChannelStack channels={channels} size={20} className="@max-[219px]:hidden" />
      <ChannelNames channels={channels} />
    </p>
  );
}
