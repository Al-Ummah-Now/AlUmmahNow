import { BUILT_IN_PACKAGES, resolvedColors } from '@al-ummah/theme-packages';
import type { ChannelDesignSummary } from '@al-ummah/shared-types';

/**
 * A channel's share card in its design (wiki AUN-CHANNEL-DESIGN §6): the page colour of the channel's
 * theme, dark unless the channel is light only. Built-in themes only (an installed theme's colours
 * are not known to the card maker); null keeps the site's card colour.
 */
export function channelCardColour(design: Pick<ChannelDesignSummary, 'themeId' | 'modes'> | null | undefined): string | null {
  const pkg = design?.themeId ? BUILT_IN_PACKAGES[design.themeId] : undefined;
  if (!pkg) return null;
  const colour = resolvedColors(pkg)[design!.modes === 'light' ? 'light' : 'dark']?.roles.background;
  return typeof colour === 'string' && /^#[0-9a-f]{6}$/i.test(colour) ? colour.toLowerCase() : null;
}
