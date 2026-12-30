/**
 * Channel design on the channel pages (wiki AUN-CHANNEL-DESIGN §6, §10): from the published design,
 * what the document renders: the theme (data-theme), the forced mode with one mode, and one style
 * block with the colour tokens and the fonts. Pure: the root layout (hard load) and the channel scope
 * (soft navigation) both use it.
 *
 * Colours are set on html[data-channel-accent], not on the channel's content: the app's colours are
 * mapped from the theme tokens on html (theme/bridge.css, materials.css), and a custom property that
 * names another resolves where it is declared, so tokens set lower down would reach almost nothing.
 * The attribute is there only while a channel page is shown. Fonts are scoped to the channel's
 * content ([data-channel-design]): the shared header keeps the theme's (CD-D7).
 *
 * The page look and the cards (corners --r-* / --fanous-radius-* / --aun-radius-*, the card colours
 * --aun-glass-*, the background image's strength) are scoped to the channel's content too, never html:
 * the stylesheets read them where the cards and buttons are, so the header, menus and drawer keep the
 * theme's (CD-D7). The background image is drawn behind the content at the published strength, the one
 * every text colour was checked against (with the colours, only on the theme they were derived for).
 */
import { BUILT_IN_THEMES } from '@al-ummah/theme-packages';
import { CHANNEL_DESIGN_FONTS, themeIdOf, type ChannelDesignBackdropImage, type PublishedChannelDesign } from '@al-ummah/shared-types';

import { CHANNEL_ACCENT_ATTR, CHANNEL_DESIGN_SCOPE, CHANNEL_IMAGE_BACKDROP_CLASS } from './attrs';
import { safeImageUrl } from './media';

const ACCENT_ROOT = `html[${CHANNEL_ACCENT_ATTR}][${CHANNEL_ACCENT_ATTR}]`;
/** The channel's content, above the theme's own root-level picks (aun-surfaces.css, fawanees.css) */
const CONTENT = CHANNEL_DESIGN_SCOPE.repeat(2);

/**
 * Vars that belong to the channel's content, not html: the page look, the cards, the image's strength
 * (CD-D7), and the secondary text on its header's hero (read only inside the channel's header)
 */
export const isContentVar = (name: string) => /^--(r-|fanous-radius-|aun-radius-|aun-glass-|aun-channel-|fanous-hero-)/.test(name);

export interface ChannelDesignRender {
  /** The theme the page shows (data-theme) */
  themeId: string;
  /** Light only / Dark only: the mode the page is forced to; null = the viewer's choice */
  forcedMode: 'light' | 'dark' | null;
  /** The tokens for the channel's content, per mode, normal and prefers-contrast: more; '' when none */
  css: string;
  /** Whether css sets colours (html[data-channel-accent] while shown) */
  accent: boolean;
  /** Whether css draws a background image (the content holds its layer) */
  backdropImage: boolean;
}

export interface SiteTheme {
  id: string;
  /** Installed packages: their version; built-ins: undefined (the built-in's own) */
  version?: string;
}

export const builtInVersion = (id: string): string | undefined => BUILT_IN_THEMES.find((t) => t.id === id)?.version;
const quote = (family: string) => (/^[a-z-]+$/i.test(family) ? family : `"${family}"`);

/**
 * The themes' body fonts (theme/fonts.css) name body, controls and .font-inter under html[data-theme]
 * [lang]; the channel's font must win inside its scope, so the scope is repeated for specificity.
 */
const FONT_SCOPE = CHANNEL_DESIGN_SCOPE.repeat(3);
const FONT_TARGETS = ':is(button,input,textarea,select,.font-inter)';

function fontCss(font: PublishedChannelDesign['font']): string {
  const faces = CHANNEL_DESIGN_FONTS[font];
  if (!faces) return '';
  const latin = [...faces.latin.slice(0, 1), ...faces.arabic].map(quote).join(',');
  const arabic = [...faces.arabic.slice(0, 1), ...faces.latin].map(quote).join(',');
  return (
    `${FONT_SCOPE},${FONT_SCOPE} ${FONT_TARGETS}{font-family:${latin}}` +
    `${FONT_SCOPE}:lang(ar),${FONT_SCOPE} :lang(ar){font-family:${arabic}}`
  );
}

type Vars = PublishedChannelDesign['vars'];

/**
 * A value safe in the stylesheet: the theme packages' rule for one CSS value (no ; { } < > \\ @, quotes,
 * comments, url(), image()/src() or expression(), no javascript:). The values are derived on the server
 * today; this keeps a stored design that is wrong from ever loading a resource or breaking out of a rule.
 */
const UNSAFE_VALUE = /[;{}<>\\@'"]|\/\*|\*\/|\b(?:url|expression|image|image-set|src)\s*\(|javascript:/i;
export const isSafeValue = (v: unknown): v is string => typeof v === 'string' && v.length <= 4000 && !UNSAFE_VALUE.test(v);

/**
 * Where the channel has its own cards, the site's card materials (system.css: --m-card, --m-raised,
 * --m-blur, built from --aun-glass-* on :root) are built again inside the content, so they read the
 * channel's cards and not the site's.
 */
const CARD_MATERIALS =
  '--m-card:linear-gradient(var(--aun-glass-surface),var(--aun-glass-surface));' +
  '--m-raised:linear-gradient(var(--aun-glass-panel-surface),var(--aun-glass-panel-surface));' +
  '--m-blur:var(--aun-glass-blur)';

const decls = (vars: Record<string, string> | undefined, content: boolean) => {
  const entries = Object.entries(vars ?? {}).filter(([k, v]) => /^--[a-z0-9-]+$/.test(k) && isSafeValue(v) && isContentVar(k) === content);
  const own = entries.map(([k, v]) => `${k}:${v}`).join(';');
  return content && entries.some(([k]) => k.startsWith('--aun-glass-')) ? `${own};${CARD_MATERIALS}` : own;
};

type Modes = PublishedChannelDesign['modes'];
const shownModes = (modes: Modes) => (['light', 'dark'] as const).filter((mode) => modes === 'both' || modes === mode);
/** html, qualified by the mode when the channel shows both */
const htmlFor = (modes: Modes, mode: 'light' | 'dark', root = 'html') => (modes === 'both' ? `${root}${mode === 'dark' ? '.dark' : ':not(.dark)'}` : root);

function modeBlocks(modes: Modes, vars: Vars): string {
  return shownModes(modes)
    .map((mode) => {
      const colours = decls(vars?.[mode], false);
      const look = decls(vars?.[mode], true);
      return (
        (colours ? `${htmlFor(modes, mode, ACCENT_ROOT)}{${colours}}` : '') +
        (look ? `${htmlFor(modes, mode)} ${CONTENT}{${look}}` : '')
      );
    })
    .join('');
}

/** Normal and prefers-contrast: more; nothing under forced colours, where the system's win (CD-D6). */
export function accentCss(modes: Modes, vars: Vars, varsMore?: Vars): string {
  const main = modeBlocks(modes, vars);
  if (!main) return '';
  const more = varsMore ? modeBlocks(modes, varsMore) : '';
  const both = more ? `@media not (prefers-contrast: more){${main}}@media (prefers-contrast: more){${more}}` : main;
  return `@media not (forced-colors: active){${both}}`;
}

const FIT: Record<ChannelDesignBackdropImage['fit'], string> = {
  cover: 'background-size:cover;background-repeat:no-repeat',
  contain: 'background-size:contain;background-repeat:no-repeat',
  tile: 'background-size:auto;background-repeat:repeat',
};

/**
 * The background image per mode: its layer (in the content) shows the published image at the strength
 * in --aun-channel-backdrop-opacity, and the theme's street is hidden under it (the strength was checked
 * over the page colour alone). An image no longer in the design's media (rejected later) is not drawn.
 */
const OPACITY_VAR = '--aun-channel-backdrop-opacity';
/** A stored strength that shows something (a missing one is 0: the layer's CSS falls back to 0) */
const visible = (value: string | undefined) => value !== undefined && Number(value) > 0;

export function backdropCss(design: Pick<PublishedChannelDesign, 'modes' | 'backdrop' | 'media'> & { vars?: PublishedChannelDesign['vars']; varsMore?: PublishedChannelDesign['varsMore'] }): string {
  // With more contrast, the more variant's vars replace the normal ones wherever it has any (accentCss)
  const moreApplies = !!design.varsMore && modeBlocks(design.modes, design.varsMore) !== '';
  return shownModes(design.modes)
    .map((mode) => {
      const image = design.backdrop?.[mode];
      const entry = image && design.media && Object.prototype.hasOwnProperty.call(design.media, image.imageId) ? design.media[image.imageId] : undefined;
      const url = safeImageUrl(entry?.url);
      if (!image || !url || !FIT[image.fit] || !(image.opacity > 0)) return '';
      // A strength stored as 0 (or none) for this mode: nothing would show, so nothing is hidden either
      if (design.vars && !visible(design.vars[mode]?.[OPACITY_VAR])) return '';
      const html = htmlFor(design.modes, mode);
      const position = image.position === 'top' ? 'center top' : 'center';
      const has = `${html}:has(.${CHANNEL_IMAGE_BACKDROP_CLASS})`;
      const rules =
        `${html} .${CHANNEL_IMAGE_BACKDROP_CLASS}{display:block;background-image:url("${url}");${FIT[image.fit]};background-position:${position}}` +
        // The theme's own backdrop under it is hidden: the .theme-bg layer, and Fawanees' lantern street
        // (globals.css paints it on .demo-layer::before/::after), since the strength was checked over the page colour alone
        `${has} .theme-bg:not(.${CHANNEL_IMAGE_BACKDROP_CLASS}){display:none}` +
        `${has}.fanous-street .demo-layer::before,${has}.fanous-street .demo-layer::after{content:none}`;
      // With more contrast, a strength of 0 means no image at all: the theme's backdrop stays
      return moreApplies && !visible(design.varsMore?.[mode]?.[OPACITY_VAR]) ? `@media not (prefers-contrast: more){${rules}}` : rules;
    })
    .join('');
}

export function channelDesignRender(design: PublishedChannelDesign | null | undefined, site: SiteTheme): ChannelDesignRender | null {
  if (!design) return null;
  const themeId = themeIdOf(design.themeRef) ?? site.id;
  const forcedMode = design.modes === 'both' ? null : design.modes;
  // Colours (and the page look and image checked with them) are shown only on the theme they were checked against (CD-D3)
  const shownRef = design.themeRef ?? `${site.id}@${site.version ?? builtInVersion(site.id) ?? ''}`;
  const checked = design.derivedFor === shownRef;
  const vars = checked ? accentCss(design.modes, design.vars, design.varsMore) : '';
  const image = checked ? backdropCss(design) : '';
  const css = `${vars}${image ? `@media not (forced-colors: active){${image}}` : ''}${fontCss(design.font)}`;
  // html[data-channel-accent] only while html itself gets colours (a look alone sets the content's)
  const accent = checked && shownModes(design.modes).some((m) => decls(design.vars?.[m], false) !== '');
  return { themeId, forcedMode, css, accent, backdropImage: image !== '' };
}

/**
 * Before first paint on a hard load (an inline script after next-themes' own): the channel's single
 * mode, with the viewer's own remembered for the way out. The viewer's stored choice is not changed.
 */
export function forcedModeScript(mode: 'light' | 'dark'): string {
  // One of two fixed literals: the stored value itself is never written into the script
  const m = mode === 'dark' ? '"dark"' : '"light"';
  return `(function(){var h=document.documentElement;h.dataset.viewerMode=h.classList.contains('dark')?'dark':'light';h.classList.remove('light','dark');h.classList.add(${m});h.style.colorScheme=${m};})();`;
}
