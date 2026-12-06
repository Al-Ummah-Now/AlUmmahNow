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
 * Page-builder blocks a channel's Home tab may use. Blocks that need the CMS media library (images,
 * galleries, image columns) or CMS posts are not offered: a channel has no CMS library.
 */
export const CHANNEL_LAYOUT_BLOCK_TYPES = ['hero', 'markdown', 'cardgrid', 'cta', 'quote', 'faq', 'stats', 'video', 'divider'] as const satisfies readonly PageBlockType[];
export type ChannelLayoutBlockType = (typeof CHANNEL_LAYOUT_BLOCK_TYPES)[number];

/** Up to 24 entries on the Home tab (the 12-section limit stays for sections). */
export const MAX_CHANNEL_LAYOUT = 24;

/**
 * One entry of the Home tab: a page-builder block, or an existing channel section by id (rendered by
 * the existing shelf components, so it looks and behaves exactly as before).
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
}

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
}

export function channelDesignSummary(d: PublishedChannelDesign | null | undefined): ChannelDesignSummary | null {
  if (!d) return null;
  return { version: d.version, themeId: themeIdOf(d.themeRef), modes: d.modes, accent: d.accent, font: d.font, derivedFor: d.derivedFor, tokens: d.tokens };
}

export const THEME_REF = /^([a-z][a-z0-9-]{1,39})@(\d+\.\d+\.\d+)$/;
export const themeIdOf = (ref: string | null | undefined): string | null => (ref ? THEME_REF.exec(ref)?.[1] ?? null : null);

export const channelDesignModesList = (modes: ChannelDesignModes): ('light' | 'dark')[] => (modes === 'both' ? ['light', 'dark'] : [modes]);

export type ChannelDesignErrorField = 'body' | 'v' | 'themeRef' | 'modes' | 'accent' | 'font' | 'layout';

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

  return { v: CHANNEL_DESIGN_VERSION, themeRef, modes: modes as ChannelDesignModes, accent, font: font as ChannelDesignFont, layout };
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
  let normalized: PageBlock[];
  try {
    normalized = normalizePageBlocks(blocks.map((b) => b.block));
  } catch (error) {
    throw new ChannelDesignError('layout', error instanceof Error ? error.message : 'blocks');
  }
  normalized.forEach((block, i) => {
    if (ids.has(block.id)) throw new ChannelDesignError('layout', `entry ${blocks[i].index} id`);
    if (hasMedia(block)) throw new ChannelDesignError('layout', `entry ${blocks[i].index} media`);
    ids.add(block.id);
    out[blocks[i].index] = { kind: 'block', block };
  });
  return out as ChannelLayoutEntry[];
}

/** Channel blocks never reference the CMS media library (a hero is gradient or plain). */
function hasMedia(block: PageBlock): boolean {
  if (block.type === 'hero') return block.background === 'image' || block.media_id !== null;
  if (block.type === 'cardgrid') return block.items.some((i) => i.media_id !== null);
  return false;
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
  published: PublishedChannelDesign | null;
  /** The newest publish job, if any */
  job: ChannelDesignJobView | null;
  history: { version: number; publishedAt: string; publishedBy: string }[];
  themes: ChannelDesignThemeOption[];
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
  design: PublishedChannelDesign | null;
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
  published: PublishedChannelDesign | null;
  history: { version: number; publishedAt: string; publishedBy: string }[];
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
  prefix: (channelId: string) => `design/${channelId}/`,
};
