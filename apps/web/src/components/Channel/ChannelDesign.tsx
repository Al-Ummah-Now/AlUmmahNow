import React from 'react';
import { headers } from 'next/headers';
import type { Channel, ChannelDesignSummary } from '@al-ummah/shared-types';
import { NONCE_HEADER } from '@/lib/security/nonce-header';
import { getSiteTheme } from '@/lib/theme/site-theme';
import { channelBackdrop, loadChannelDesignForPage } from '@/lib/channel-design/server';
import { ChannelDesignScope } from './ChannelDesignScope';

/** A channel page in its published design (wiki AUN-CHANNEL-DESIGN §6); the site's design otherwise. */
export async function ChannelDesign({ channel, children }: { channel: Channel & { design?: ChannelDesignSummary | null }; children: React.ReactNode }) {
  if (!channel.design) return <>{children}</>;
  const site = await getSiteTheme();
  const design = await loadChannelDesignForPage(channel, site);
  if (!design) return <>{children}</>;
  const nonce = (await headers()).get(NONCE_HEADER) ?? undefined;
  return (
    <ChannelDesignScope themeId={design.themeId} forcedMode={design.forcedMode} css={design.css} accent={design.accent} backdropImage={design.backdropImage} backdrop={channelBackdrop(design, site)} themeCss={design.themeCss} nonce={nonce}>
      {children}
    </ChannelDesignScope>
  );
}
