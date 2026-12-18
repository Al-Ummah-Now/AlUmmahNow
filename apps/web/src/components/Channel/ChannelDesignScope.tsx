'use client';

/**
 * The channel's design on its pages (wiki AUN-CHANNEL-DESIGN §6): the channel's theme and mode
 * prevail over the viewer's while a channel page is shown.
 *
 * - Hard load: the root layout already rendered data-theme, and its inline script forced the mode
 *   before first paint; this scope keeps them.
 * - Soft navigation (a link into or out of a channel): applied in a layout effect, before the new
 *   page's first paint, with a short cross-fade (none with reduced motion). Leaving restores the
 *   viewer's theme and mode. The viewer's stored choice is never changed (no setTheme).
 * - next-themes re-applies the viewer's mode on mount and when it changes (another tab, the device);
 *   while one mode is forced, a class observer puts the channel's back before the next paint and
 *   remembers the viewer's for the way out.
 * - Colours go on html[data-channel-accent] (lib/channel-design/render.ts says why); fonts are scoped
 *   to [data-channel-design], the channel's content, so the shared header keeps the theme's (CD-D7).
 */

import React, { useLayoutEffect } from 'react';
import { CHANNEL_ACCENT_ATTR, CHANNEL_BACKDROP_ATTR as BACKDROP_ATTR, CHANNEL_IMAGE_BACKDROP_CLASS } from '@/lib/channel-design/attrs';

export interface ChannelDesignScopeProps {
  themeId: string;
  forcedMode: 'light' | 'dark' | null;
  css: string;
  /** css sets colours: html[data-channel-accent] while shown */
  accent: boolean;
  /** css draws the channel's background image (its layer is in the content, where its strength is set) */
  backdropImage?: boolean;
  /** The channel theme's backdrop when it is not the site's (null: the site's stays) */
  backdrop: string | null;
  /** An installed theme's compiled, checked CSS (scoped to its own data-theme) */
  themeCss: string | null;
  nonce?: string;
  children: React.ReactNode;
}

const FADE_MS = 160;
export const CHANNEL_SWAP_ATTR = 'data-channel-swap';

type Mode = 'light' | 'dark';
const modeOf = (html: HTMLElement): Mode => (html.classList.contains('dark') ? 'dark' : 'light');

function applyMode(html: HTMLElement, mode: Mode) {
  if (html.classList.contains(mode) && !html.classList.contains(mode === 'dark' ? 'light' : 'dark')) return;
  html.classList.remove('light', 'dark');
  html.classList.add(mode);
  html.style.colorScheme = mode;
}

/** A short cross-fade, unless the viewer asked for less motion. */
function fade(html: HTMLElement) {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  html.setAttribute(CHANNEL_SWAP_ATTR, '');
  window.setTimeout(() => html.removeAttribute(CHANNEL_SWAP_ATTR), FADE_MS + 40);
}

export function ChannelDesignScope({ themeId, forcedMode, css, accent, backdropImage = false, backdrop, themeCss, nonce, children }: ChannelDesignScopeProps) {
  useLayoutEffect(() => {
    const html = document.documentElement;
    // The site's theme, for the way back (the root layout renders it; a page without one had it as data-theme)
    if (!html.dataset.siteTheme) html.dataset.siteTheme = html.dataset.theme ?? '';
    if (html.dataset.theme !== themeId || (forcedMode !== null && modeOf(html) !== forcedMode)) fade(html);
    html.dataset.theme = themeId;
    html.dataset.channelMode = forcedMode ?? 'both';
    html.toggleAttribute(CHANNEL_ACCENT_ATTR, accent);
    html.toggleAttribute(BACKDROP_ATTR, backdrop !== null);
    let observer: MutationObserver | null = null;
    if (forcedMode) {
      html.dataset.viewerMode ??= modeOf(html);
      applyMode(html, forcedMode);
      observer = new MutationObserver(() => {
        if (modeOf(html) === forcedMode) return;
        html.dataset.viewerMode = modeOf(html);
        applyMode(html, forcedMode);
      });
      observer.observe(html, { attributes: true, attributeFilter: ['class'] });
    }
    return () => {
      observer?.disconnect();
      const site = html.dataset.siteTheme ?? '';
      if (html.dataset.theme !== site || (forcedMode && html.dataset.viewerMode !== forcedMode)) fade(html);
      if (site) html.dataset.theme = site;
      delete html.dataset.channelMode;
      html.removeAttribute(CHANNEL_ACCENT_ATTR);
      html.removeAttribute(BACKDROP_ATTR);
      const own = html.dataset.viewerMode as Mode | undefined;
      if (forcedMode && own) applyMode(html, own);
      delete html.dataset.viewerMode;
    };
  }, [themeId, forcedMode, accent, backdrop]);

  return (
    <>
      {themeCss && <style nonce={nonce} data-channel-theme={themeId} dangerouslySetInnerHTML={{ __html: themeCss }} />}
      {backdrop !== null && <div className="theme-bg channel-backdrop" aria-hidden="true" dangerouslySetInnerHTML={{ __html: backdrop }} />}
      {css && <style nonce={nonce} data-channel-design-style="" dangerouslySetInnerHTML={{ __html: css }} />}
      <div data-channel-design="" className="contents">
        {backdropImage && <div className={CHANNEL_IMAGE_BACKDROP_CLASS} aria-hidden="true" data-testid="channel-image-backdrop" />}
        {children}
      </div>
    </>
  );
}
