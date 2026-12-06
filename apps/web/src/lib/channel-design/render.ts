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
 */
import { BUILT_IN_THEMES } from '@al-ummah/theme-packages';
import { CHANNEL_DESIGN_FONTS, themeIdOf, type PublishedChannelDesign } from '@al-ummah/shared-types';

import { CHANNEL_ACCENT_ATTR, CHANNEL_DESIGN_SCOPE } from './attrs';

const ACCENT_ROOT = `html[${CHANNEL_ACCENT_ATTR}][${CHANNEL_ACCENT_ATTR}]`;

export interface ChannelDesignRender {
  /** The theme the page shows (data-theme) */
  themeId: string;
  /** Light only / Dark only: the mode the page is forced to; null = the viewer's choice */
  forcedMode: 'light' | 'dark' | null;
  /** The tokens for the channel's content, per mode, normal and prefers-contrast: more; '' when none */
  css: string;
  /** Whether css sets colours (html[data-channel-accent] while shown) */
  accent: boolean;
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

const decls = (vars: Record<string, string> | undefined) =>
  Object.entries(vars ?? {})
    .filter(([k, v]) => /^--[a-z0-9-]+$/.test(k) && typeof v === 'string' && !/[;{}<>\\]/.test(v))
    .map(([k, v]) => `${k}:${v}`)
    .join(';');

function modeBlocks(modes: PublishedChannelDesign['modes'], vars: Vars): string {
  return (['light', 'dark'] as const)
    .filter((mode) => modes === 'both' || modes === mode)
    .map((mode) => {
      const sel = modes === 'both' ? `${ACCENT_ROOT}${mode === 'dark' ? '.dark' : ':not(.dark)'}` : ACCENT_ROOT;
      const body = decls(vars?.[mode]);
      return body ? `${sel}{${body}}` : '';
    })
    .join('');
}

/** Normal and prefers-contrast: more; nothing under forced colours, where the system's win (CD-D6). */
export function accentCss(modes: PublishedChannelDesign['modes'], vars: Vars, varsMore?: Vars): string {
  const main = modeBlocks(modes, vars);
  if (!main) return '';
  const more = varsMore ? modeBlocks(modes, varsMore) : '';
  const both = more ? `@media not (prefers-contrast: more){${main}}@media (prefers-contrast: more){${more}}` : main;
  return `@media not (forced-colors: active){${both}}`;
}

export function channelDesignRender(design: PublishedChannelDesign | null | undefined, site: SiteTheme): ChannelDesignRender | null {
  if (!design) return null;
  const themeId = themeIdOf(design.themeRef) ?? site.id;
  const forcedMode = design.modes === 'both' ? null : design.modes;
  // Colours are shown only on the theme they were checked against (CD-D3)
  const shownRef = design.themeRef ?? `${site.id}@${site.version ?? builtInVersion(site.id) ?? ''}`;
  const colours = design.accent && design.derivedFor === shownRef ? accentCss(design.modes, design.vars, design.varsMore) : '';
  return { themeId, forcedMode, css: `${colours}${fontCss(design.font)}`, accent: colours !== '' };
}

/**
 * Before first paint on a hard load (an inline script after next-themes' own): the channel's single
 * mode, with the viewer's own remembered for the way out. The viewer's stored choice is not changed.
 */
export function forcedModeScript(mode: 'light' | 'dark'): string {
  const m = JSON.stringify(mode);
  return `(function(){var h=document.documentElement;h.dataset.viewerMode=h.classList.contains('dark')?'dark':'light';h.classList.remove('light','dark');h.classList.add(${m});h.style.colorScheme=${m};})();`;
}
