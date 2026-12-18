/** Attributes the channel design puts on the page (wiki AUN-CHANNEL-DESIGN §6); no theme code, for client bundles. */

/** The channel's content (fonts are scoped to it) */
export const CHANNEL_DESIGN_SCOPE = '[data-channel-design]';
/** On <html> while a channel page with colours is shown */
export const CHANNEL_ACCENT_ATTR = 'data-channel-accent';
/** On <html> while the channel shows its theme's backdrop instead of the site's (globals.css) */
export const CHANNEL_BACKDROP_ATTR = 'data-channel-backdrop';
/** The channel's own background image layer, in its content (lib/channel-design/render.ts paints it per mode) */
export const CHANNEL_IMAGE_BACKDROP_CLASS = 'channel-image-backdrop';
