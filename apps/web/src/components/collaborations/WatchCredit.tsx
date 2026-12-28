'use client';

import { useState } from 'react';
import { Bell, ChevronDown } from 'lucide-react';
import { moreChannels } from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { joinWord, type CreditChannel } from '@/lib/collaborations/credit';
import { ChannelStack } from './ChannelCredit';
import { ChannelsSheet, useSubscribedChannels } from './ChannelsSheet';
import { collaborationTexts } from './strings';

/**
 * The watch page's channel block for a video of two channels or more: pictures, the owner's name, and under it
 * "and B" or "and 3 more". Two lines, so a phone has room for both names beside the button; a second name
 * that still does not fit whole becomes "and 1 more", as on the cards.
 * The block and its Subscribe both open the sheet, where each channel has its own button.
 */
export function WatchCredit({ channels, kids = false }: { channels: readonly CreditChannel[]; kids?: boolean }) {
  const { lang } = useLanguage();
  const text = collaborationTexts(lang);
  const [open, setOpen] = useState(false);
  const { any, all, set } = useSubscribedChannels(channels, !kids);
  const show = () => setOpen(true);
  const others = channels.length - 1;
  return (
    <>
      <button type="button" onClick={show} aria-haspopup="dialog" title={text.openChannels} data-testid="watch-credit"
        className="flex min-h-11! min-w-0 items-center gap-2.5 max-[359px]:basis-full rounded-[var(--r-md)] text-start focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fanous-color-focus-ring)]">
        {/* Smaller on a phone, so the owner's name keeps its room beside Subscribe */}
        <ChannelStack channels={channels} size={32} max={2} surface="var(--fanous-color-background)" className="sm:hidden" />
        <ChannelStack channels={channels} size={40} surface="var(--fanous-color-background)" className="max-sm:hidden" />
        <span className="min-w-0">
          <span className="watch-channel-name"><bdi>{channels[0].name}</bdi></span>{' '}
          <span className="watch-subs block truncate">{others > 1 ? moreChannels(others, lang) : (
            <span className="credit-two">
              <span className="credit-fit">
                <span className="credit-both">{joinWord(text.and, channels[1].name)}<bdi>{channels[1].name}</bdi></span>
                <span aria-hidden="true" className="credit-short whitespace-nowrap">{moreChannels(1, lang)}</span>
              </span>
            </span>
          )}</span>
        </span>
      </button>
      {!kids && any && (
        <button type="button" onClick={show} aria-haspopup="dialog" className={`b b-sm watch-sub max-sm:min-h-11! max-[359px]:ms-0! max-[359px]:w-full ${all ? 'b-secondary' : 'b-primary'}`} data-testid="watch-subscribe-menu">
          {all && <Bell aria-hidden="true" />}
          {all ? text.subscribedMenu : text.subscribeMenu}
          <ChevronDown aria-hidden="true" />
        </button>
      )}
      <ChannelsSheet channels={channels} open={open} onOpenChange={setOpen} kids={kids} onSubscribed={set} />
    </>
  );
}
