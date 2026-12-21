/**
 * Large link previews (2026-11-15, owner: "its only a small image with text to the side, cant make
 * it a big one with text under?"). WhatsApp, Telegram, iMessage, Facebook/Messenger, LinkedIn,
 * Slack and Discord pick the large card (image on top, title and description under) only when the
 * og:image is wide; a portrait or square image (a Short's frame, a channel avatar, the app icon)
 * gets the small thumbnail at the side. WhatsApp also drops images over ~300 KB.
 *
 * So every share image is a 1200x630 (1.91:1) JPEG made by /og/<kind>/<id>.jpg
 * (app/og/[kind]/[file]/route.ts). This file is the pure part: which kind of card a source makes.
 */

import { stableSourceKey } from './source-key';
import fanousTokens from '../../../../../packages/fanous-tokens/tokens/fanous.tokens.json';
import { pageBrand } from '@/lib/brand';

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;
export const CARD_TYPE = 'image/jpeg';
/** Quality of the card JPEG: a photo card stays well under WhatsApp's ~300 KB */
export const CARD_QUALITY = 82;

/** Sources this close to 1.91:1 fill the card (cropping at most ~16% of one side); others are framed. */
const FILL_MIN_ASPECT = 1.6;
const FILL_MAX_ASPECT = 2.3;

/**
 * - `fill`: a wide image (a landscape video frame), cropped to 1200x630 around its centre.
 * - `framed`: the whole image, as large as fits, centred on a blurred, dimmed copy of itself
 *   (a Short's vertical frame, a square image). Nothing is added: no logo, badge or text.
 * - `avatar`: a channel without a banner: its logo, a 420px circle, centred on CHANNEL_PAGE_COLOUR.
 *   A channel with a banner uses channelLayout (the banner whole, the logo at its bottom-start corner).
 */
export type CardLayout =
  | { kind: 'fill' }
  | { kind: 'framed'; width: number; height: number; left: number; top: number }
  | { kind: 'avatar'; size: number; left: number; top: number };

export const AVATAR_SIZE = 420;

/** The page colour behind a channel logo without a banner: the Fanous `night` token (the dark page of production's theme) */
export const CHANNEL_PAGE_COLOUR: string = fanousTokens.color.brand.night.$value;

export function cardLayout(width: number, height: number): CardLayout {
  if (!(width > 0) || !(height > 0)) return { kind: 'fill' };
  const aspect = width / height;
  if (aspect >= FILL_MIN_ASPECT && aspect <= FILL_MAX_ASPECT) return { kind: 'fill' };
  // As large as fits inside the card (a Short's 720x1280 frame becomes 354x630)
  const scale = Math.min(CARD_WIDTH / width, CARD_HEIGHT / height);
  const w = Math.min(CARD_WIDTH, Math.round(width * scale));
  const h = Math.min(CARD_HEIGHT, Math.round(height * scale));
  return { kind: 'framed', width: w, height: h, left: Math.round((CARD_WIDTH - w) / 2), top: Math.round((CARD_HEIGHT - h) / 2) };
}

/**
 * A channel with a banner (owner's pick, V3, 2026-11-15): the banner covers the whole card, cropped
 * around its centre to fill it (never stretched), with the round logo (232 px, about 37% of the card
 * height) on top of it at the bottom-start corner: left in English, right in Arabic, an even
 * CHANNEL_MARGIN from the side and bottom edges so it is never clipped. Without a banner the logo
 * sits centred on the page colour (avatarLayout).
 */
export const CHANNEL_MARGIN = 40;
export const CHANNEL_LOGO_SIZE = 232;

export interface Box { left: number; top: number; width: number; height: number }
/** `source`: the part of the banner shown (a centred crop), in the banner's own pixels */
export interface ChannelLayout { banner: Box; source: Box; logo: Box }

export function channelLayout(bannerWidth: number, bannerHeight: number, rtl: boolean): ChannelLayout {
  const w = bannerWidth > 0 ? bannerWidth : CARD_WIDTH;
  const h = bannerHeight > 0 ? bannerHeight : CARD_HEIGHT;
  const cardAspect = CARD_WIDTH / CARD_HEIGHT;
  // The centred crop of the banner with the card's shape (cover)
  const source = w / h > cardAspect
    ? { width: Math.round(h * cardAspect), height: h, left: Math.round((w - h * cardAspect) / 2), top: 0 }
    : { width: w, height: Math.round(w / cardAspect), left: 0, top: Math.round((h - w / cardAspect) / 2) };
  const logoLeft = rtl ? CARD_WIDTH - CHANNEL_MARGIN - CHANNEL_LOGO_SIZE : CHANNEL_MARGIN;
  return {
    banner: { left: 0, top: 0, width: CARD_WIDTH, height: CARD_HEIGHT },
    source,
    logo: { left: logoLeft, top: CARD_HEIGHT - CHANNEL_MARGIN - CHANNEL_LOGO_SIZE, width: CHANNEL_LOGO_SIZE, height: CHANNEL_LOGO_SIZE },
  };
}

export function avatarLayout(): Extract<CardLayout, { kind: 'avatar' }> {
  return { kind: 'avatar', size: AVATAR_SIZE, left: Math.round((CARD_WIDTH - AVATAR_SIZE) / 2), top: Math.round((CARD_HEIGHT - AVATAR_SIZE) / 2) };
}

/** og:image entries for a card URL (Meta's apps and LinkedIn read type and secure_url). */
export function cardOgImages(url: string, alt?: string) {
  return [{ url, secureUrl: url, type: CARD_TYPE, width: CARD_WIDTH, height: CARD_HEIGHT, ...(alt ? { alt } : {}) }];
}

/** Card paths: `/og/v/<videoId>.jpg`, `/og/c/<channelId>.jpg`, `/og/i/<base64url image URL>.jpg` */
export type CardKind = 'v' | 'c' | 'i';
const CARD_PATH = /^\/og\/(v|c|i)\/([A-Za-z0-9_-]{1,2048})\.jpg$/;

export function parseCardPath(pathname: string): { kind: CardKind; id: string } | null {
  const m = CARD_PATH.exec(pathname);
  return m ? { kind: m[1] as CardKind, id: m[2] } : null;
}

const trimOrigin = (origin: string) => origin.replace(/\/+$/, '');

/** A video's card; `version` (channelCardVersion of its thumbnail) changes the URL when the thumbnail changes */
export const videoCardUrl = (origin: string, videoId: string, version?: string | null) =>
  `${trimOrigin(origin)}/og/v/${encodeURIComponent(videoId)}.jpg${version && CARD_VERSION.test(version) ? `?v=${version}` : ''}`;
/** What a card version may look like (`?v=`): short lowercase base36 */
export const CARD_VERSION = /^[0-9a-z]{1,13}$/;

/**
 * A short, stable version of the pictures a channel card is made from (avatar and banner, without
 * their signatures). It goes in the card URL (`?v=`), so a new avatar or banner is a new URL:
 * WhatsApp, Facebook, Telegram, LinkedIn and Slack keep an og:image by URL for days or weeks and
 * would otherwise go on showing the old card (or a brand card cached while the card was not ready).
 * FNV-1a, base36: synchronous, so page metadata can use it.
 */
export function channelCardVersion(...sources: Array<string | null | undefined>): string {
  const text = sources.map((s) => (s ? stableSourceKey(s) : '')).join('|');
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

/**
 * Which channel card build a URL asks for. Part of every channel card version, so changing it gives
 * every channel a new card URL and link-preview caches fetch it again. c4 (2026-12-15): cards that
 * had lost their banner (stored logo-only after a failed banner load) are rebuilt with it.
 */
export const CHANNEL_CARD_REVISION = 'c4';

/** The version (`?v=`) of a channel's card: its avatar and banner, and the card build */
export const channelPicturesVersion = (avatarUrl?: string | null, coverUrl?: string | null): string =>
  channelCardVersion(CHANNEL_CARD_REVISION, avatarUrl, coverUrl);

/**
 * A channel's card; Arabic pages mirror it (the logo at the right), so the language is part of the URL.
 * `version` (channelPicturesVersion) changes the URL when the pictures change.
 */
export const channelCardUrl = (origin: string, channelId: string, lang?: string | null, version?: string | null) => {
  const query = [version && CARD_VERSION.test(version) ? `v=${version}` : '', lang === 'ar' ? 'lang=ar' : ''].filter(Boolean).join('&');
  return `${trimOrigin(origin)}/og/c/${encodeURIComponent(channelId)}.jpg${query ? `?${query}` : ''}`;
};

function base64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): string | null {
  try {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** A card for any public image on our hosts (a post's picture, an article cover) */
export const imageCardUrl = (origin: string, imageUrl: string) => `${trimOrigin(origin)}/og/i/${base64Url(imageUrl)}.jpg`;

/** The site's own card: the brand's art (1200x630, as supplied), used when a page has no image */
export const siteCardPath = (): string => pageBrand().logo.shareImage;
