/**
 * Channel design (wiki AUN-CHANNEL-DESIGN): a channel's own theme (with its modes), one theme
 * colour, a Home tab built from typed blocks and a curated font pair. A per-tier entitlement
 * (`channelDesign`, Unlimited by default, CD-D1); the channel OWNER's tier decides.
 *
 * The draft is what Studio edits (`ChannelDesignInput`). Publishing derives the accent tokens
 * with @al-ummah/theme-packages (deriveChannelAccent: clamped to the theme gate's contrast rules)
 * and stores a `PublishedChannelDesign` on the channel record, which every surface reads.
 */
import { normalizePageBlocks, type PageBlock, type PageBlockType } from './page-blocks.ts';

export const CHANNEL_DESIGN_VERSION = 1 as const;

/** Light and dark, light only or dark only (owner, 2026-12-05). The channel's choice prevails on its pages. */
export const CHANNEL_DESIGN_MODES = ['both', 'light', 'dark'] as const;
export type ChannelDesignModes = (typeof CHANNEL_DESIGN_MODES)[number];

/**
 * Curated, self-hosted pairs with proper Arabic (CD-D10). `theme` keeps the theme's own pair.
 * The families are the files every app already ships (apps/web/src/theme/font-faces.css).
 */
export const CHANNEL_DESIGN_FONTS = {
  theme: null,
  kufi: { latin: ['Inter', 'system-ui', 'sans-serif'], arabic: ['Noto Kufi Arabic', 'system-ui', 'sans-serif'] },
  naskh: { latin: ['Source Serif 4', 'Georgia', 'serif'], arabic: ['Amiri', 'serif'] },
} as const;
export type ChannelDesignFont = keyof typeof CHANNEL_DESIGN_FONTS;
export const CHANNEL_DESIGN_FONT_IDS = Object.keys(CHANNEL_DESIGN_FONTS) as ChannelDesignFont[];

/**
 * Page-builder blocks a channel's Home tab may use. Images (hero backgrounds, image, gallery, image
 * columns, card images) come from the channel's own moderated image library (`media_id` is a channel
 * image id, never a URL and never a CMS library item). CMS posts and the CMS-only `layout` block are
 * not offered.
 */
export const CHANNEL_LAYOUT_BLOCK_TYPES = ['hero', 'markdown', 'image', 'gallery', 'columns', 'cardgrid', 'cta', 'quote', 'faq', 'stats', 'video', 'divider'] as const satisfies readonly PageBlockType[];
export type ChannelLayoutBlockType = (typeof CHANNEL_LAYOUT_BLOCK_TYPES)[number];

/** Up to 24 entries on the Home tab (the 12-section limit stays for sections). */
export const MAX_CHANNEL_LAYOUT = 24;

/**
 * One entry of the Home tab: a page-builder block, or an existing channel section by id (rendered by
 * the existing shelf components, so it looks and behaves exactly as before).
 *
 * On a channel, a block's `media_id` (hero, image, columns, and gallery/cardgrid items) holds a channel
 * image id (`CHANNEL_DESIGN_IMAGE_ID`, a string) or null: the page-builder type names it `number` for
 * the CMS library. Read it with `channelBlockMediaIds`; the published design resolves it through
 * `PublishedChannelDesign.media`.
 */
export type ChannelLayoutEntry =
  | { kind: 'block'; block: PageBlock }
  | { kind: 'section'; id: string; sectionId: string };

export interface ChannelDesignInput {
  v: typeof CHANNEL_DESIGN_VERSION;
  /** '<themeId>@<version>' (pinned, like a scholar site's themeRef); null = the platform's theme */
  themeRef: string | null;
  modes: ChannelDesignModes;
  /** '#rrggbb'; null = the theme's own colours */
  accent: string | null;
  font: ChannelDesignFont;
  /** null = the Home tab is the channel's sections, in their stored order (as before) */
  layout: ChannelLayoutEntry[] | null;
  /** The full colour palette per mode (null or absent = the theme's own colours, with `accent` on top) */
  palette?: ChannelDesignPalette | null;
  /** The page's feel: corners and surfaces (null or absent = the theme's own) */
  style?: ChannelDesignStyle | null;
  /** A background image behind the channel's pages, per mode (null or absent = none) */
  backdrop?: ChannelDesignBackdrop | null;
}

// ── Palette, style and backdrop (all optional: a v1 design without them is unchanged) ──────────────

/** One mode's colours, each '#rrggbb' or null (the theme's own). Every one is clamped for readability on publish. */
export interface ChannelModePalette {
  /** The page */
  background?: string | null;
  /** Cards and panels */
  surface?: string | null;
  /** Buttons, tabs, links and highlights (wins over `accent` in this mode) */
  primary?: string | null;
  /** Secondary fills (tonal buttons, chips) */
  secondary?: string | null;
  /** Body text */
  text?: string | null;
}

export const CHANNEL_PALETTE_KEYS = ['background', 'surface', 'primary', 'secondary', 'text'] as const;
export type ChannelPaletteKey = (typeof CHANNEL_PALETTE_KEYS)[number];

export interface ChannelDesignPalette {
  light?: ChannelModePalette | null;
  dark?: ChannelModePalette | null;
}

export const CHANNEL_DESIGN_CORNERS = ['sharp', 'rounded', 'pill'] as const;
export type ChannelDesignCorners = (typeof CHANNEL_DESIGN_CORNERS)[number];
export const CHANNEL_DESIGN_SURFACES = ['solid', 'tinted', 'glass'] as const;
export type ChannelDesignSurfaces = (typeof CHANNEL_DESIGN_SURFACES)[number];

/** The page's feel; null fields keep the theme's. */
export interface ChannelDesignStyle {
  corners?: ChannelDesignCorners | null;
  surfaces?: ChannelDesignSurfaces | null;
}

export const CHANNEL_BACKDROP_FITS = ['cover', 'tile', 'contain'] as const;
export type ChannelBackdropFit = (typeof CHANNEL_BACKDROP_FITS)[number];
export const CHANNEL_BACKDROP_POSITIONS = ['center', 'top'] as const;
export type ChannelBackdropPosition = (typeof CHANNEL_BACKDROP_POSITIONS)[number];
/** How strongly the image shows through (it sits under the page's colour so text stays readable). */
export const CHANNEL_BACKDROP_OPACITY = { min: 0.05, max: 0.6, default: 0.25 } as const;

export interface ChannelDesignBackdropImage {
  /** A channel image id from the design image library */
  imageId: string;
  fit: ChannelBackdropFit;
  opacity: number;
  position?: ChannelBackdropPosition;
}

export interface ChannelDesignBackdrop {
  light?: ChannelDesignBackdropImage | null;
  dark?: ChannelDesignBackdropImage | null;
}

// ── The channel's design image library ─────────────────────────────────────────────────────────

export const CHANNEL_DESIGN_MAX_IMAGES = 24;
export const CHANNEL_DESIGN_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const CHANNEL_DESIGN_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type ChannelDesignImageType = (typeof CHANNEL_DESIGN_IMAGE_TYPES)[number];
/** A channel image id: what a backdrop or a block names (never a URL). */
export const CHANNEL_DESIGN_IMAGE_ID = /^[a-zA-Z0-9_-]{8,64}$/;
export const CHANNEL_DESIGN_IMAGE_ALT_MAX = 200;

/** One image of the library (`design/{channelId}/images.json`). Moderated like a channel banner (VR16). */
export interface ChannelDesignImage {
  id: string;
  url: string;
  alt: string;
  contentType: string;
  bytes: number;
  width?: number | null;
  height?: number | null;
  /** pending: still being checked (shown to the channel's designers only); rejected: never shown */
  status: 'approved' | 'pending' | 'rejected';
  createdAt: string;
  /** The image check's review id (internal: matches the moderation result to the image) */
  reviewId?: string | null;
}

/** A referenced image as a published design serves it (the shape servePageBlocks' media lookup returns). */
export interface ChannelDesignMediaEntry {
  url: string;
  alt: string;
  width: number | null;
  height: number | null;
}

/** Studio › Design › Colour: where the colour picker starts with no colour chosen (a neutral grey), and the hex field's example. Values, not styling. */
export const CHANNEL_DESIGN_PICKER_START = '#888888';
export const CHANNEL_DESIGN_HEX_EXAMPLE = '#1F8A70';

export const DEFAULT_CHANNEL_DESIGN: ChannelDesignInput = { v: 1, themeRef: null, modes: 'both', accent: null, font: 'theme', layout: null };

type ByMode<T> = Partial<Record<'light' | 'dark', T>>;

/** The colours apps use (native channel screens, share cards), per enabled mode. */
export interface ChannelDesignTokens {
  primary: string;
  onPrimary: string;
  link: string;
  indicator: string;
  focusRing: string;
  accent: string;
  /** With a palette: the page, card, text and secondary colours (as derived and clamped) */
  background?: string;
  surface?: string;
  textPrimary?: string;
  secondary?: string;
}

export interface ChannelDesignCheck { fg: string; bg: string; ratio: number; min: number }

/** What a publish stores on the channel record (field `design`) and serves. */
export interface PublishedChannelDesign extends ChannelDesignInput {
  version: number;
  publishedAt: string;
  publishedBy: string;
  /**
   * The theme the colours were derived against ('<id>@<version>'). With themeRef null it is the site's
   * theme at publish time: a surface applies the colours only while that theme is the one shown, and
   * otherwise keeps the theme's own colours (never an unchecked pairing).
   */
  derivedFor: string;
  /** Custom properties for the channel's content, per enabled mode (normal and prefers-contrast: more) */
  vars: ByMode<Record<string, string>>;
  varsMore: ByMode<Record<string, string>>;
  tokens: ByMode<ChannelDesignTokens>;
  checks: ByMode<ChannelDesignCheck[]>;
  /** Modes whose colours were moved for readability ("Adjusted for readability") */
  clamped: ('light' | 'dark')[];
  /**
   * The library images the design names (backdrop, blocks), snapshotted at publish: a page needs no
   * other read to draw them. An image rejected later is removed from it by the moderation result.
   */
  media?: Record<string, ChannelDesignMediaEntry>;
}

/** A published design as an answer carries it: what a page draws, and when it was published. */
export type ShownChannelDesign = Omit<PublishedChannelDesign, 'publishedBy'>;

/** The short form on the channel object (GET /api/channels/:id), enough for the apps' first paint. */
export interface ChannelDesignSummary {
  version: number;
  themeId: string | null;
  modes: ChannelDesignModes;
  accent: string | null;
  font: ChannelDesignFont;
  /** The theme the tokens were derived against ('<id>@<version>') */
  derivedFor: string;
  tokens: ByMode<ChannelDesignTokens>;
  /** The design sets page colours of its own (background, cards, text…) */
  hasCustomPalette?: boolean;
  /** The design has a page background image */
  hasBackdrop?: boolean;
}

const paletteSet = (p: ChannelDesignPalette | null | undefined): boolean =>
  !!p && (['light', 'dark'] as const).some((m) => CHANNEL_PALETTE_KEYS.some((k) => typeof p[m]?.[k] === 'string'));
const backdropSet = (b: ChannelDesignBackdrop | null | undefined): boolean => !!b && !!(b.light?.imageId || b.dark?.imageId);

export function channelDesignSummary(d: ShownChannelDesign | null | undefined): ChannelDesignSummary | null {
  if (!d) return null;
  const summary: ChannelDesignSummary = { version: d.version, themeId: themeIdOf(d.themeRef), modes: d.modes, accent: d.accent, font: d.font, derivedFor: d.derivedFor, tokens: d.tokens };
  // Only when set: a v1 design's summary stays exactly as it was
  if (paletteSet(d.palette)) summary.hasCustomPalette = true;
  if (backdropSet(d.backdrop)) summary.hasBackdrop = true;
  return summary;
}

export const THEME_REF = /^([a-z][a-z0-9-]{1,39})@(\d+\.\d+\.\d+)$/;
export const themeIdOf = (ref: string | null | undefined): string | null => (ref ? THEME_REF.exec(ref)?.[1] ?? null : null);

export const channelDesignModesList = (modes: ChannelDesignModes): ('light' | 'dark')[] => (modes === 'both' ? ['light', 'dark'] : [modes]);

export type ChannelDesignErrorField = 'body' | 'v' | 'themeRef' | 'modes' | 'accent' | 'font' | 'layout' | 'palette' | 'style' | 'backdrop';

export class ChannelDesignError extends Error {
  readonly field: ChannelDesignErrorField;
  readonly detail?: string;
  constructor(field: ChannelDesignErrorField, detail?: string) {
    super(`invalid_channel_design: ${field}${detail ? ` (${detail})` : ''}`);
    this.name = 'ChannelDesignError';
    this.field = field;
    this.detail = detail;
  }
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const ENTRY_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SECTION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface NormalizeDesignOptions {
  /** Installed theme refs ('<id>@<version>') a channel may choose. */
  themeRefs?: readonly string[];
  /** The channel's section ids; a layout may name only these. */
  sectionIds?: readonly string[];
}

/**
 * Checks and normalises a draft from Studio. Throws ChannelDesignError naming the field. Blocks go
 * through the page builder's own `normalizePageBlocks` (types, lengths, URLs), restricted to the
 * types a channel may use, with no CMS media.
 */
export function normalizeChannelDesign(raw: unknown, opts: NormalizeDesignOptions = {}): ChannelDesignInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ChannelDesignError('body');
  const input = raw as Record<string, unknown>;
  if (input.v !== undefined && input.v !== CHANNEL_DESIGN_VERSION) throw new ChannelDesignError('v');

  let themeRef: string | null = null;
  if (input.themeRef !== null && input.themeRef !== undefined && input.themeRef !== '') {
    if (typeof input.themeRef !== 'string' || !THEME_REF.test(input.themeRef)) throw new ChannelDesignError('themeRef');
    if (opts.themeRefs && !opts.themeRefs.includes(input.themeRef)) throw new ChannelDesignError('themeRef', 'not_installed');
    themeRef = input.themeRef;
  }

  const modes = input.modes ?? 'both';
  if (!(CHANNEL_DESIGN_MODES as readonly unknown[]).includes(modes)) throw new ChannelDesignError('modes');

  let accent: string | null = null;
  if (input.accent !== null && input.accent !== undefined && input.accent !== '') {
    if (typeof input.accent !== 'string' || !HEX.test(input.accent)) throw new ChannelDesignError('accent');
    accent = input.accent.toLowerCase();
  }

  const font = input.font ?? 'theme';
  if (typeof font !== 'string' || !(CHANNEL_DESIGN_FONT_IDS as string[]).includes(font)) throw new ChannelDesignError('font');

  const layout = input.layout === null || input.layout === undefined ? null : normalizeChannelLayout(input.layout, opts.sectionIds);

  const out: ChannelDesignInput = { v: CHANNEL_DESIGN_VERSION, themeRef, modes: modes as ChannelDesignModes, accent, font: font as ChannelDesignFont, layout };
  out.palette = normalizePalette(input.palette);
  out.style = normalizeStyle(input.style);
  out.backdrop = normalizeBackdrop(input.backdrop);
  return out;
}

const isAbsent = (v: unknown) => v === null || v === undefined;
const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function normalizePalette(raw: unknown): ChannelDesignPalette | null {
  if (isAbsent(raw)) return null;
  if (!isPlainObject(raw)) throw new ChannelDesignError('palette', 'not_object');
  const out: ChannelDesignPalette = {};
  for (const key of Object.keys(raw)) if (key !== 'light' && key !== 'dark') throw new ChannelDesignError('palette', `unknown ${key}`);
  for (const mode of ['light', 'dark'] as const) {
    const m = raw[mode];
    if (isAbsent(m)) continue;
    if (!isPlainObject(m)) throw new ChannelDesignError('palette', `${mode} not_object`);
    const colours: ChannelModePalette = {};
    for (const key of Object.keys(m)) if (!(CHANNEL_PALETTE_KEYS as readonly string[]).includes(key)) throw new ChannelDesignError('palette', `${mode}.${key} unknown`);
    for (const key of CHANNEL_PALETTE_KEYS) {
      const v = m[key];
      if (isAbsent(v) || v === '') continue;
      if (typeof v !== 'string' || !HEX.test(v)) throw new ChannelDesignError('palette', `${mode}.${key}`);
      colours[key] = v.toLowerCase();
    }
    if (Object.keys(colours).length) out[mode] = colours;
  }
  return out.light || out.dark ? out : null;
}

export function normalizeStyle(raw: unknown): ChannelDesignStyle | null {
  if (isAbsent(raw)) return null;
  if (!isPlainObject(raw)) throw new ChannelDesignError('style', 'not_object');
  for (const key of Object.keys(raw)) if (key !== 'corners' && key !== 'surfaces') throw new ChannelDesignError('style', `unknown ${key}`);
  const out: ChannelDesignStyle = {};
  if (!isAbsent(raw.corners)) {
    if (!(CHANNEL_DESIGN_CORNERS as readonly unknown[]).includes(raw.corners)) throw new ChannelDesignError('style', 'corners');
    out.corners = raw.corners as ChannelDesignCorners;
  }
  if (!isAbsent(raw.surfaces)) {
    if (!(CHANNEL_DESIGN_SURFACES as readonly unknown[]).includes(raw.surfaces)) throw new ChannelDesignError('style', 'surfaces');
    out.surfaces = raw.surfaces as ChannelDesignSurfaces;
  }
  return out.corners || out.surfaces ? out : null;
}

export function normalizeBackdrop(raw: unknown): ChannelDesignBackdrop | null {
  if (isAbsent(raw)) return null;
  if (!isPlainObject(raw)) throw new ChannelDesignError('backdrop', 'not_object');
  for (const key of Object.keys(raw)) if (key !== 'light' && key !== 'dark') throw new ChannelDesignError('backdrop', `unknown ${key}`);
  const out: ChannelDesignBackdrop = {};
  for (const mode of ['light', 'dark'] as const) {
    const b = raw[mode];
    if (isAbsent(b)) continue;
    if (!isPlainObject(b)) throw new ChannelDesignError('backdrop', `${mode} not_object`);
    if (typeof b.imageId !== 'string' || !CHANNEL_DESIGN_IMAGE_ID.test(b.imageId)) throw new ChannelDesignError('backdrop', `${mode}.imageId`);
    const fit = b.fit ?? 'cover';
    if (!(CHANNEL_BACKDROP_FITS as readonly unknown[]).includes(fit)) throw new ChannelDesignError('backdrop', `${mode}.fit`);
    const opacity = b.opacity ?? CHANNEL_BACKDROP_OPACITY.default;
    if (typeof opacity !== 'number' || !Number.isFinite(opacity) || opacity < CHANNEL_BACKDROP_OPACITY.min || opacity > CHANNEL_BACKDROP_OPACITY.max) {
      throw new ChannelDesignError('backdrop', `${mode}.opacity`);
    }
    const image: ChannelDesignBackdropImage = { imageId: b.imageId, fit: fit as ChannelBackdropFit, opacity: Math.round(opacity * 100) / 100 };
    if (!isAbsent(b.position)) {
      if (!(CHANNEL_BACKDROP_POSITIONS as readonly unknown[]).includes(b.position)) throw new ChannelDesignError('backdrop', `${mode}.position`);
      image.position = b.position as ChannelBackdropPosition;
    }
    out[mode] = image;
  }
  return out.light || out.dark ? out : null;
}

export function normalizeChannelLayout(raw: unknown, sectionIds?: readonly string[]): ChannelLayoutEntry[] {
  if (!Array.isArray(raw)) throw new ChannelDesignError('layout', 'not_list');
  if (raw.length > MAX_CHANNEL_LAYOUT) throw new ChannelDesignError('layout', 'too_many');
  const ids = new Set<string>();
  const sections = new Set<string>();
  const blocks: { index: number; block: unknown }[] = [];
  const out: (ChannelLayoutEntry | null)[] = [];
  raw.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') throw new ChannelDesignError('layout', `entry ${index}`);
    const e = entry as Record<string, unknown>;
    if (e.kind === 'section') {
      if (typeof e.id !== 'string' || !ENTRY_ID.test(e.id) || ids.has(e.id)) throw new ChannelDesignError('layout', `entry ${index} id`);
      if (typeof e.sectionId !== 'string' || !SECTION_ID.test(e.sectionId) || sections.has(e.sectionId)) throw new ChannelDesignError('layout', `entry ${index} section`);
      if (sectionIds && !sectionIds.includes(e.sectionId)) throw new ChannelDesignError('layout', `entry ${index} unknown_section`);
      ids.add(e.id);
      sections.add(e.sectionId);
      out.push({ kind: 'section', id: e.id, sectionId: e.sectionId });
      return;
    }
    if (e.kind === 'block') {
      const block = e.block as Record<string, unknown> | undefined;
      if (!block || typeof block !== 'object') throw new ChannelDesignError('layout', `entry ${index} block`);
      if (!(CHANNEL_LAYOUT_BLOCK_TYPES as readonly unknown[]).includes(block.type)) throw new ChannelDesignError('layout', `entry ${index} type`);
      blocks.push({ index, block });
      out.push(null);
      return;
    }
    throw new ChannelDesignError('layout', `entry ${index} kind`);
  });
  // Channel image ids are taken out before the page builder's checks (its media_id is a CMS library
  // number) and put back after: a block may name only a channel image id, never a URL or a CMS item
  const media = blocks.map((b) => takeChannelMedia(b.block, b.index));
  let normalized: PageBlock[];
  try {
    normalized = normalizePageBlocks(media.map((m) => m.block));
  } catch (error) {
    throw new ChannelDesignError('layout', error instanceof Error ? error.message : 'blocks');
  }
  normalized.forEach((block, i) => {
    if (ids.has(block.id)) throw new ChannelDesignError('layout', `entry ${blocks[i].index} id`);
    putChannelMedia(block, media[i].ids);
    ids.add(block.id);
    out[blocks[i].index] = { kind: 'block', block };
  });
  return out as ChannelLayoutEntry[];
}

type MediaSlots = { own: string | null; items: (string | null)[] };

/** A channel image id, or null; anything else (a URL, a CMS library number) is refused. */
function channelMediaId(v: unknown, index: number): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !CHANNEL_DESIGN_IMAGE_ID.test(v)) throw new ChannelDesignError('layout', `entry ${index} media`);
  return v;
}

/** The raw block without its media ids (for normalizePageBlocks), and the ids it named. */
function takeChannelMedia(raw: unknown, index: number): { block: unknown; ids: MediaSlots } {
  const ids: MediaSlots = { own: null, items: [] };
  if (!isPlainObject(raw)) return { block: raw, ids };
  const block: Record<string, unknown> = { ...raw };
  if ('media_id' in block) {
    ids.own = channelMediaId(block.media_id, index);
    block.media_id = null;
  }
  if (Array.isArray(block.items)) {
    block.items = block.items.map((item) => {
      if (!isPlainObject(item) || !('media_id' in item)) {
        ids.items.push(null);
        return item;
      }
      ids.items.push(channelMediaId(item.media_id, index));
      return { ...item, media_id: null };
    });
  }
  return { block, ids };
}

const MEDIA_BLOCKS = new Set(['hero', 'image', 'columns']);
const MEDIA_ITEM_BLOCKS = new Set(['gallery', 'cardgrid']);

function putChannelMedia(block: PageBlock, ids: MediaSlots): void {
  const b = block as unknown as { type: string; background?: string; media_id: unknown; items?: { media_id: unknown }[] };
  // A hero shows an image only with background 'image'; any other block type never names one
  if (MEDIA_BLOCKS.has(b.type) && !(b.type === 'hero' && b.background !== 'image')) b.media_id = ids.own;
  else if ('media_id' in b) b.media_id = null;
  if (b.items) b.items.forEach((item, i) => {
    if ('media_id' in item) item.media_id = MEDIA_ITEM_BLOCKS.has(b.type) ? ids.items[i] ?? null : null;
  });
}

/** The channel image ids a block names (hero background, image, columns, gallery and card images). */
export function channelBlockMediaIds(block: PageBlock): string[] {
  const b = block as unknown as { type: string; background?: string; media_id?: unknown; items?: { media_id?: unknown }[] };
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === 'string' && CHANNEL_DESIGN_IMAGE_ID.test(v)) out.push(v);
  };
  if (MEDIA_BLOCKS.has(b.type) && !(b.type === 'hero' && b.background !== 'image')) add(b.media_id);
  if (MEDIA_ITEM_BLOCKS.has(b.type)) for (const item of b.items ?? []) add(item.media_id);
  return out;
}

/** Every library image a design names: its backdrops, then its blocks' images (deduplicated, in order). */
export function collectChannelDesignImageIds(design: Pick<ChannelDesignInput, 'layout'> & Partial<Pick<ChannelDesignInput, 'backdrop'>>): string[] {
  const ids = new Set<string>();
  for (const mode of ['light', 'dark'] as const) {
    const id = design.backdrop?.[mode]?.imageId;
    if (id) ids.add(id);
  }
  for (const entry of design.layout ?? []) if (entry.kind === 'block') for (const id of channelBlockMediaIds(entry.block)) ids.add(id);
  return [...ids];
}

export const channelDesignMediaEntry = (image: ChannelDesignImage): ChannelDesignMediaEntry => ({ url: image.url, alt: image.alt, width: image.width ?? null, height: image.height ?? null });

/**
 * The library images a published design snapshots: every named image that has passed its check. A
 * named image still pending is added to the published design when it is approved (and a rejected one
 * removed), so visitors never see an image before it is checked.
 */
export function channelDesignMedia(design: Pick<ChannelDesignInput, 'layout'> & Partial<Pick<ChannelDesignInput, 'backdrop'>>, images: readonly ChannelDesignImage[]): Record<string, ChannelDesignMediaEntry> {
  const byId = new Map(images.map((i) => [i.id, i]));
  const out: Record<string, ChannelDesignMediaEntry> = {};
  for (const id of collectChannelDesignImageIds(design)) {
    const image = byId.get(id);
    if (image?.status === 'approved') out[id] = channelDesignMediaEntry(image);
  }
  return out;
}

/**
 * The Home tab as stored sections, as layout entries: what Studio shows the first time the owner
 * opens Layout (CD-D9). Lossless: each section keeps its id and its order; its settings stay on the
 * section itself.
 */
export function layoutFromSections(sections: readonly { id: string; position?: number | null }[]): ChannelLayoutEntry[] {
  return [...sections]
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (a.s.position ?? a.i) - (b.s.position ?? b.i) || a.i - b.i)
    .slice(0, MAX_CHANNEL_LAYOUT)
    .map(({ s }, i) => ({ kind: 'section' as const, id: `s-${i + 1}`, sectionId: s.id }));
}

/** Section ids in the order the layout names them (a section it does not name, one added since, follows in its stored order). */
export const layoutSectionIds = (layout: readonly ChannelLayoutEntry[]): string[] => layout.flatMap((e) => (e.kind === 'section' ? [e.sectionId] : []));

/** What Studio's Design area shows without the entitlement, from the Upgrade page's mode (CD-D12). */
export type ChannelDesignUpgrade = 'pay' | 'request' | 'closed';

/** A theme a channel may choose: the built-ins and the published installed packages. */
export interface ChannelDesignThemeOption {
  /** '<id>@<version>' */
  ref: string;
  id: string;
  version: string;
  name: { en: string; ar: string };
  kind: string;
  builtIn: boolean;
  /** Installed packages: their stylesheet (built-ins ship with every app) */
  css: string | null;
}

/** The Studio read: GET /api/channels/:id/design/draft. */
export interface ChannelDesignStudioView {
  entitled: boolean;
  upgrade: ChannelDesignUpgrade;
  draft: ChannelDesignInput;
  /** ETag of the stored draft; null when there is none yet (the published design or the default) */
  draftEtag: string | null;
  published: ShownChannelDesign | null;
  /** The newest publish job, if any */
  job: ChannelDesignJobView | null;
  history: { version: number; publishedAt: string }[];
  themes: ChannelDesignThemeOption[];
  /** The channel's design image library (empty without the entitlement) */
  images?: ChannelDesignImage[];
}

/** A publish, as Studio shows it: the admin job of kind 'channel.design-publish'. */
export interface ChannelDesignJobView {
  id: string;
  channelId: string;
  status: 'queued' | 'running' | 'retrying' | 'succeeded' | 'failed' | 'cancelled';
  attempts: number;
  error: string | null;
  /** The version it wrote, once it succeeded */
  version: number | null;
  createdAt: string;
  updatedAt: string;
}

/** The public read: GET /api/channels/:id/design. null when the channel has no design or its owner's tier no longer includes it. */
export interface PublicChannelDesign {
  design: ShownChannelDesign | null;
  /** The theme's stylesheet when it is an installed package (built-ins ship with every app) */
  themeCss: string | null;
}

/** An admin reset to the platform default (wiki AUN-CHANNEL-DESIGN §14.4), kept on the channel record. */
export interface ChannelDesignReset {
  at: string;
  by: string;
  reason: string;
  /** The version that was live when it was reset */
  version: number | null;
}

/** The videos admin's Design panel: GET (admin) /channels/:id/design. */
export interface ChannelDesignAdminView {
  entitled: boolean;
  published: ShownChannelDesign | null;
  history: { version: number; publishedAt: string }[];
  job: ChannelDesignJobView | null;
  reset: ChannelDesignReset | null;
}

/** An admin's reason for a reset: required, kept in the audit log and shown to the owner. */
export const CHANNEL_DESIGN_RESET_REASON = { min: 10, max: 500 } as const;

/** Published versions kept per channel; older ones are deleted by the publish job. */
export const CHANNEL_DESIGN_HISTORY_KEEP = 20;

/** R2 keys in the channel module's bucket (channel_sections). */
export const channelDesignKeys = {
  draft: (channelId: string) => `design/${channelId}/draft.json`,
  version: (channelId: string, version: number) => `design/${channelId}/v/${String(version).padStart(6, '0')}.json`,
  versions: (channelId: string) => `design/${channelId}/v/`,
  images: (channelId: string) => `design/${channelId}/images.json`,
  prefix: (channelId: string) => `design/${channelId}/`,
};
