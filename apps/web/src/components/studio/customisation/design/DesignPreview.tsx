'use client';

/**
 * The Design tab's preview (wiki AUN-CHANNEL-DESIGN §5, §9): one card per enabled mode, painted from
 * the chosen theme's own colours and the same derivation the publish job runs (deriveChannelDesign:
 * the theme colour, the palette, the page look and the background image's strength), so what is shown
 * is what ships. Under each card, every checked pair with its ratio, and "Adjusted for readability"
 * where a colour was moved.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { Check } from 'lucide-react';
import { CHANNEL_DESIGN_FONTS, formatInteger, formatNumber, type ChannelDesignInput, type ChannelDesignThemeOption, type DesignStudioTranslations } from '@al-ummah/shared-types';
import type { ChannelDesignDerived, ThemePackage } from '@al-ummah/theme-packages';
import { cn } from '@/lib/utils';
import { safeImageUrl } from '@/lib/channel-design/media';
import type { DesignImage } from '@/lib/studio/design-client';

type Mode = 'light' | 'dark';
type ThemeLib = typeof import('@al-ummah/theme-packages');

export interface DesignDerivation {
  lib: ThemeLib;
  colors: ReturnType<ThemeLib['resolvedColors']>;
  design: ChannelDesignDerived;
}

const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);
const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** Loads the theme library on demand (the built-in packages are ~70 kB): only Studio's Design tab needs it. */
function useThemeLib(): ThemeLib | null {
  const [lib, setLib] = useState<ThemeLib | null>(null);
  useEffect(() => {
    let live = true;
    void import('@al-ummah/theme-packages').then((m) => { if (live) setLib(m); });
    return () => { live = false; };
  }, []);
  return lib;
}

/** The package of a theme option: a built-in from the library, an installed one from its theme.json (same-origin proxy). */
function usePackage(lib: ThemeLib | null, theme: ChannelDesignThemeOption | null): ThemePackage | null {
  const [installed, setInstalled] = useState<{ ref: string; pkg: ThemePackage } | null>(null);
  const builtIn = lib && theme ? lib.BUILT_IN_PACKAGES[theme.id] ?? null : null;
  useEffect(() => {
    if (!theme || theme.builtIn || !theme.css || installed?.ref === theme.ref) return;
    let live = true;
    // Same origin (the page's CSP connect-src has no admin-api): the theme-packages proxy serves it
    fetch(`/api/theme-packages/${encodeURIComponent(theme.id)}/${encodeURIComponent(theme.version)}/theme.json`)
      .then((r) => (r.ok ? r.json() : null))
      .then((pkg: ThemePackage | null) => { if (live && pkg) setInstalled({ ref: theme.ref, pkg }); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [theme, installed?.ref]);
  if (builtIn) return builtIn;
  return installed && theme && installed.ref === theme.ref ? installed.pkg : null;
}

/** The draft as the publish job derives it, against the theme it will be shown in (null while loading). */
export function useDesignDerivation(draft: ChannelDesignInput, theme: ChannelDesignThemeOption | null): DesignDerivation | null {
  const lib = useThemeLib();
  const pkg = usePackage(lib, theme);
  const { modes, accent, palette, style, backdrop } = draft;
  return useMemo(() => {
    if (!lib || !pkg) return null;
    const strength = (m: Mode) => (backdrop?.[m]?.imageId ? { opacity: backdrop[m]!.opacity } : null);
    return {
      lib,
      colors: lib.resolvedColors(pkg),
      design: lib.deriveChannelDesign(pkg, { modes, accent, palette: palette ?? null, style: style ?? null, backdrop: { light: strength('light'), dark: strength('dark') } }),
    };
  }, [lib, pkg, modes, accent, palette, style, backdrop]);
}

/** What one mode of the page shows: the theme's roles with the design's vars on top. */
export function shownColours(derived: DesignDerivation, mode: Mode) {
  const roles = derived.colors[mode].roles as Record<string, string>;
  const vars = derived.design.vars[mode] ?? {};
  const tokens = derived.design.tokens[mode];
  const role = (name: string) => vars[`--fanous-color-${kebab(name)}`] ?? roles[name];
  return {
    role,
    vars,
    background: tokens?.background ?? role('background'),
    surface: tokens?.surface ?? role('surface'),
    text: tokens?.textPrimary ?? role('textPrimary'),
    primary: tokens?.primary ?? role('primary'),
    onPrimary: tokens?.onPrimary ?? role('onPrimary'),
    link: tokens?.link ?? role('link'),
    indicator: tokens?.indicator ?? role('primaryEdge'),
    /** The card colour as the page paints it (a colour, or a translucent mix over the page) */
    card: vars['--aun-glass-surface'] ?? role('surface'),
    cardRadius: vars['--aun-radius-card'] ?? undefined,
    buttonRadius: vars['--aun-radius-button'] ?? undefined,
  };
}

interface Props {
  draft: ChannelDesignInput;
  derived: DesignDerivation | null;
  /** The theme the colours are derived against: the chosen one, or the site's now */
  theme: ChannelDesignThemeOption | null;
  channelName: string;
  text: DesignStudioTranslations;
  lang: 'en' | 'ar';
  /** The Home tab's entries, top to bottom (the layout's names) */
  home?: string[];
  /** The channel's images (the background image's thumbnail) */
  images?: readonly DesignImage[];
}

export function DesignPreview({ draft, derived, theme, channelName, text, lang, home = [], images = [] }: Props) {
  const modes: Mode[] = draft.modes === 'both' ? ['light', 'dark'] : [draft.modes];
  return (
    <section aria-labelledby="design-preview-heading" className="space-y-3" data-testid="design-preview">
      <h2 id="design-preview-heading" className="text-base font-semibold text-foreground">{text.previewHeading}</h2>
      {!derived ? (
        <div className="h-48 animate-pulse rounded-xl bg-muted" aria-hidden="true" />
      ) : (
        <div className={cn('grid gap-4', modes.length === 2 && 'lg:grid-cols-2')}>
          {modes.map((mode) => (
            <ModePreview key={mode} mode={mode} draft={draft} derived={derived} channelName={channelName} text={text} lang={lang} home={home} images={images} />
          ))}
        </div>
      )}
      {theme && draft.themeRef === null && (
        <p className="text-xs text-muted-foreground" data-testid="design-derived-for">{fill(text.derivedFor, { theme: theme.name[lang] })}</p>
      )}
    </section>
  );
}

function ModePreview({ mode, draft, derived, channelName, text, lang, home, images }: {
  mode: Mode;
  draft: ChannelDesignInput;
  derived: DesignDerivation;
  channelName: string;
  text: DesignStudioTranslations;
  lang: 'en' | 'ar';
  home: string[];
  images: readonly DesignImage[];
}) {
  const c = shownColours(derived, mode);
  const checks = derived.design.checks[mode] ?? [];
  const clamped = derived.design.clamped.includes(mode);
  const fellBack = derived.design.fellBack.includes(mode);
  const font = CHANNEL_DESIGN_FONTS[draft.font];
  const family = font ? [...(lang === 'ar' ? font.arabic : font.latin), ...(lang === 'ar' ? font.latin : font.arabic)].map((f) => (f.includes(' ') ? `"${f}"` : f)).join(', ') : undefined;
  const ratio = (n: number) => formatNumber(lang, Math.floor(n * 10) / 10, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const backdrop = draft.backdrop?.[mode];
  const image = backdrop ? images.find((i) => i.id === backdrop.imageId && i.status !== 'rejected') : undefined;
  const strength = derived.design.backdropOpacity[mode] ?? 0;
  // Our own image hosts only, plain characters only (the same rule as the channel page)
  const imageUrl = image ? safeImageUrl(image.url) : null;
  const swatchBg = (bg: string) => (bg === 'card' ? c.card : bg === 'backdrop' ? c.background : c.role(bg) ?? c.surface);
  const swatchFg = (fg: string) => (fg in (derived.design.tokens[mode] ?? {}) ? (derived.design.tokens[mode] as unknown as Record<string, string>)[fg] : c.role(fg)) ?? c.text;

  return (
    <figure className="m-0 min-w-0 space-y-2" data-testid={`design-preview-${mode}`} data-mode={mode}>
      <figcaption className="text-sm font-medium text-foreground">{mode === 'light' ? text.previewLight : text.previewDark}</figcaption>
      <div
        className="relative isolate overflow-hidden rounded-xl border"
        style={{ background: c.background, color: c.text, borderColor: c.role('outline'), colorScheme: mode, fontFamily: family }}
        aria-hidden="true"
      >
        {imageUrl && strength > 0 && (
          <div
            className="absolute inset-0 -z-10"
            data-testid={`design-preview-image-${mode}`}
            style={{
              backgroundImage: `url("${imageUrl}")`,
              backgroundSize: backdrop!.fit === 'tile' ? 'auto' : backdrop!.fit,
              backgroundRepeat: backdrop!.fit === 'tile' ? 'repeat' : 'no-repeat',
              backgroundPosition: backdrop!.position === 'top' ? 'center top' : 'center',
              opacity: strength,
            }}
          />
        )}
        <div className="h-16" style={{ background: `linear-gradient(135deg, ${c.role('heroStart')}, ${c.role('heroEnd')})`, borderBlockEnd: `3px solid ${c.indicator}` }} />
        <div className="space-y-3 p-4">
          <div className="space-y-3 border p-3" style={{ background: c.card, borderColor: c.role('divider'), borderRadius: c.cardRadius ?? '0.75rem' }} data-testid={`design-preview-card-${mode}`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="min-w-0 truncate text-base font-semibold">{channelName}</span>
              <span className="inline-flex min-h-9 items-center px-4 text-sm font-semibold" style={{ background: c.primary, color: c.onPrimary, borderRadius: c.buttonRadius ?? '9999px' }}>{text.previewSubscribe}</span>
            </div>
            <div className="flex gap-4 border-b text-sm" style={{ borderColor: c.role('divider') }}>
              <span className="pb-2 font-semibold" style={{ color: c.link, borderBlockEnd: `2px solid ${c.indicator}` }}>{text.previewTabHome}</span>
              <span className="pb-2" style={{ color: c.role('textSecondary') }}>{text.previewTabVideos}</span>
              <span className="pb-2" style={{ color: c.role('textSecondary') }}>{text.previewTabAbout}</span>
            </div>
            <p className="text-sm" style={{ color: c.role('textSecondary') }}>
              <span style={{ color: c.link, textDecoration: 'underline' }}>{text.previewLink}</span>
            </p>
          </div>
          {home.length > 0 && (
            <ol className="m-0 list-none space-y-1.5 p-0" data-testid={`design-preview-home-${mode}`}>
              {home.slice(0, 6).map((name, i) => (
                <li key={i} className="own-dir truncate border px-3 py-1.5 text-xs" dir="auto" style={{ background: c.card, borderColor: c.role('divider'), color: c.role('textSecondary'), borderRadius: c.cardRadius ?? '0.375rem' }}>{name}</li>
              ))}
            </ol>
          )}
        </div>
      </div>
      {imageUrl && strength > 0 && (
        <p className="text-xs text-muted-foreground" data-testid={`design-preview-image-note-${mode}`}>{fill(text.previewImageNote, { percent: formatInteger(lang, Math.round(strength * 100)) })}</p>
      )}
      {fellBack ? (
        <p className="text-xs text-muted-foreground" data-testid={`design-fell-back-${mode}`}>{text.fellBack}</p>
      ) : clamped ? (
        <p className="text-xs text-muted-foreground" data-testid={`design-adjusted-${mode}`}>
          <span className="font-medium text-foreground">{text.adjusted}.</span> {text.adjustedHelp}
        </p>
      ) : null}
      {checks.length > 0 && (
        <details className="text-xs">
          <summary className="min-h-11 cursor-pointer py-3 font-medium text-foreground">{text.contrastHeading}</summary>
          <p className="mb-2 text-muted-foreground">{text.contrastHelp}</p>
          <ul className="space-y-1" data-testid={`design-contrast-${mode}`}>
            {checks.map((check, i) => (
              <li key={`${check.fg}-${check.bg}-${i}`} className="flex items-center gap-2">
                <span className="inline-flex h-6 w-10 shrink-0 items-center justify-center rounded border text-[11px] font-semibold" style={{ background: swatchBg(check.bg), color: swatchFg(check.fg), borderColor: c.role('outline') }}>Aa</span>
                <bdi className="min-w-0 flex-1 truncate font-mono" dir="ltr">{check.fg} / {check.bg}</bdi>
                <span className="shrink-0 text-muted-foreground">{fill(text.readoutRatio, { ratio: ratio(check.ratio), min: ratio(check.min), one: formatInteger(lang, 1) })}</span>
                <Check aria-label={text.contrastPass} className="h-4 w-4 shrink-0 text-[var(--fanous-color-success-text,currentColor)]" />
              </li>
            ))}
          </ul>
        </details>
      )}
    </figure>
  );
}
