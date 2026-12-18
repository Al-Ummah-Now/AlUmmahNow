import { cache } from 'react';
import type { Channel } from '@al-ummah/shared-types';
import type { ChannelDesignSummary } from '@al-ummah/shared-types';
import { loadPublicChannelDesign, loadPublicChannelImages, loadPublicVideo } from '@/lib/embed/content';
import { packageCss, type ActiveSiteTheme } from '@/lib/theme/site-theme';
import { channelDesignRender, type ChannelDesignRender } from './render';
import { decodeHandleSegment, loadChannelByHandle, loadChannelById } from '@/lib/channel-loaders';
import { isValidContentId } from '@/lib/embed/params';
import backdrops from '@/theme/demo-backdrops.json';

export interface ChannelDesignForPage extends ChannelDesignRender {
  /** An installed theme's compiled CSS (scoped to its own data-theme), checked like the site's */
  themeCss: string | null;
}

/** An installed theme's stylesheet only from the admin API the site's own theme comes from. */
function fromAdminApi(url: string): boolean {
  const admin = process.env.ADMIN_API_URL;
  if (!admin) return false;
  try {
    return new URL(url).origin === new URL(admin).origin;
  } catch {
    return false;
  }
}

/**
 * What a channel page renders for the channel's design. The channel record carries a summary while
 * its owner's tier includes design (no read at all otherwise).
 */
export const loadChannelDesignForPage = cache(async (channel: Pick<Channel, 'id'> & { design?: ChannelDesignSummary | null }, site: ActiveSiteTheme): Promise<ChannelDesignForPage | null> => {
  if (!channel.design) return null;
  const answer = await loadPublicChannelDesign(channel.id);
  const render = channelDesignRender(answer?.design, site);
  if (!render) return null;
  let themeCss: string | null = null;
  if (answer?.themeCss && render.themeId !== site.id) {
    const css = fromAdminApi(answer.themeCss) ? await packageCss(answer.themeCss, render.themeId) : null;
    // The theme can't be shown: neither can the colours checked against it (the site's design renders)
    if (!css) return null;
    themeCss = css;
  }
  return { ...render, themeCss };
});

/**
 * The root layout's first paint for a channel page or a video embed (the middleware names it,
 * lib/channel-url.ts): the same answer the channel's layout renders, from the same per-request reads.
 */
export async function channelDesignForRoute(route: string | null, site: ActiveSiteTheme): Promise<ChannelDesignForPage | null> {
  if (!route) return null;
  try {
    const [kind, value] = [route.slice(0, route.indexOf(':')), route.slice(route.indexOf(':') + 1)];
    let channel: (Channel & { design?: ChannelDesignSummary | null }) | null = null;
    if (kind === 'id' && isValidContentId(value)) channel = await loadChannelById(value);
    else if (kind === 'video' && isValidContentId(value)) {
      // An embed: the video's channel, read anonymously like the rest of the frame
      const channelId = (await loadPublicVideo(value))?.channelId;
      const images = channelId && isValidContentId(channelId) ? await loadPublicChannelImages(channelId) : null;
      return images ? await loadChannelDesignForPage({ id: images.id, design: images.design }, site) : null;
    }
    else if (kind === 'handle') {
      const handle = decodeHandleSegment(value);
      channel = handle ? await loadChannelByHandle(handle) : null;
    }
    return channel ? await loadChannelDesignForPage(channel, site) : null;
  } catch {
    return null;
  }
}

/** The channel theme's backdrop when it is not the site's ('' for an installed theme: none); null keeps the site's. */
export function channelBackdrop(design: ChannelDesignForPage, site: ActiveSiteTheme): string | null {
  if (design.themeId === site.id) return null;
  return (backdrops as Record<string, string>)[design.themeId] ?? '';
}
