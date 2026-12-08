'use client';

/**
 * The Design tab's preview (wiki AUN-CHANNEL-DESIGN §5, §9): one card per enabled mode, painted from
 * the chosen theme's own colours and the same derivation the publish job runs (deriveChannelAccent),
 * so what is shown is what ships. Under each card, every checked pair with its ratio, and "Adjusted
 * for readability" where the colour was moved.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { Check } from 'lucide-react';
import { CHANNEL_DESIGN_FONTS, formatNumber, type ChannelDesignInput, type ChannelDesignThemeOption, type DesignStudioTranslations } from '@al-ummah/shared-types';
import type { ChannelAccent, ThemePackage } from '@al-ummah/theme-packages';
import { cn } from '@/lib/utils';

type Mode = 'light' | 'dark';
type ThemeLib = typeof import('@al-ummah/theme-packages');

interface Props {
  draft: ChannelDesignInput;
  /** The theme the colours are derived against: the chosen one, or the site's now */
  theme: ChannelDesignThemeOption | null;
  channelName: string;
  text: DesignStudioTranslations;
  lang: 'en' | 'ar';
  /** The Home tab's entries, top to bottom (the layout's names) */
  home?: string[];
}

const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);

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

export function DesignPreview({ draft, theme, channelName, text, lang, home = [] }: Props) {
  const lib = useThemeLib();
  const pkg = usePackage(lib, theme);
  const modes: Mode[] = draft.modes === 'both' ? ['light', 'dark'] : [draft.modes];
  const derived = useMemo(() => {
    if (!lib || !pkg) return null;
    return { colors: lib.resolvedColors(pkg), accent: lib.deriveChannelAccent(pkg, draft.accent, draft.modes) as ChannelAccent };
  }, [lib, pkg, draft.accent, draft.modes]);

  return (
    <section aria-labelledby="design-preview-heading" className="space-y-3" data-testid="design-preview">
      <h2 id="design-preview-heading" className="text-base font-semibold text-foreground">{text.previewHeading}</h2>
      {!derived ? (
        <div className="h-48 animate-pulse rounded-xl bg-muted" aria-hidden="true" />
      ) : (
        <div className={cn('grid gap-4', modes.length === 2 && 'lg:grid-cols-2')}>
          {modes.map((mode) => (
            <ModePreview key={mode} mode={mode} draft={draft} derived={derived} channelName={channelName} text={text} lang={lang} home={home} />
          ))}
        </div>
      )}
      {theme && draft.themeRef === null && (
        <p className="text-xs text-muted-foreground" data-testid="design-derived-for">{fill(text.derivedFor, { theme: theme.name[lang] })}</p>
      )}
    </section>
  );
}

function ModePreview({ mode, draft, derived, channelName, text, lang, home }: {
  mode: Mode;
  draft: ChannelDesignInput;
  derived: { colors: ReturnType<ThemeLib['resolvedColors']>; accent: ChannelAccent };
  channelName: string;
  text: DesignStudioTranslations;
  lang: 'en' | 'ar';
  home: string[];
}) {
  const roles = derived.colors[mode].roles;
  const tokens = derived.accent.tokens[mode];
  const checks = derived.accent.checks[mode] ?? [];
  const clamped = derived.accent.clamped.includes(mode);
  const fellBack = derived.accent.fellBack.includes(mode);
  const primary = tokens?.primary ?? roles.primary;
  const onPrimary = tokens?.onPrimary ?? roles.onPrimary;
  const link = tokens?.link ?? roles.link;
  const indicator = tokens?.indicator ?? roles.primaryEdge;
  const font = CHANNEL_DESIGN_FONTS[draft.font];
  const family = font ? [...(lang === 'ar' ? font.arabic : font.latin), ...(lang === 'ar' ? font.latin : font.arabic)].map((f) => (f.includes(' ') ? `"${f}"` : f)).join(', ') : undefined;
  const ratio = (n: number) => formatNumber(lang, Math.floor(n * 10) / 10, { minimumFractionDigits: 1, maximumFractionDigits: 1 });

  return (
    <figure className="m-0 space-y-2" data-testid={`design-preview-${mode}`} data-mode={mode}>
      <figcaption className="text-sm font-medium text-foreground">{mode === 'light' ? text.previewLight : text.previewDark}</figcaption>
      <div
        className="overflow-hidden rounded-xl border"
        style={{ background: roles.background, color: roles.textPrimary, borderColor: roles.outline, colorScheme: mode, fontFamily: family }}
        aria-hidden="true"
      >
        <div className="h-16" style={{ background: `linear-gradient(135deg, ${roles.heroStart}, ${roles.heroEnd})`, borderBlockEnd: `3px solid ${indicator}` }} />
        <div className="space-y-3 p-4" style={{ background: roles.surface }}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="min-w-0 truncate text-base font-semibold">{channelName}</span>
            <span className="inline-flex min-h-9 items-center rounded-full px-4 text-sm font-semibold" style={{ background: primary, color: onPrimary }}>{text.previewSubscribe}</span>
          </div>
          <div className="flex gap-4 border-b text-sm" style={{ borderColor: roles.divider }}>
            <span className="pb-2 font-semibold" style={{ color: link, borderBlockEnd: `2px solid ${indicator}` }}>{text.previewTabHome}</span>
            <span className="pb-2" style={{ color: roles.textSecondary }}>{text.previewTabVideos}</span>
            <span className="pb-2" style={{ color: roles.textSecondary }}>{text.previewTabAbout}</span>
          </div>
          <p className="text-sm" style={{ color: roles.textSecondary }}>
            <span style={{ color: link, textDecoration: 'underline' }}>{text.previewLink}</span>
          </p>
          {home.length > 0 && (
            <ol className="m-0 list-none space-y-1.5 p-0" data-testid={`design-preview-home-${mode}`}>
              {home.slice(0, 6).map((name, i) => (
                <li key={i} className="truncate rounded-md border px-3 py-1.5 text-xs" dir="auto" style={{ background: roles.surfaceRaised ?? roles.background, borderColor: roles.divider, color: roles.textSecondary }}>{name}</li>
              ))}
            </ol>
          )}
        </div>
      </div>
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
            {checks.map((c) => (
              <li key={`${c.fg}-${c.bg}`} className="flex items-center gap-2">
                <span className="inline-flex h-6 w-10 shrink-0 items-center justify-center rounded border text-[11px] font-semibold" style={{ background: derived.colors[mode].roles[c.bg] ?? roles.surface, color: (c.fg in (tokens ?? {}) ? (tokens as unknown as Record<string, string>)[c.fg] : derived.colors[mode].roles[c.fg]) ?? roles.textPrimary, borderColor: roles.outline }}>Aa</span>
                <bdi className="min-w-0 flex-1 truncate font-mono" dir="ltr">{c.fg} / {c.bg}</bdi>
                <span className="shrink-0 text-muted-foreground">{fill(text.contrastRatio, { ratio: ratio(c.ratio), min: ratio(c.min) })}</span>
                <Check aria-label={text.contrastPass} className="h-4 w-4 shrink-0 text-[var(--fanous-color-success-text,currentColor)]" />
              </li>
            ))}
          </ul>
        </details>
      )}
    </figure>
  );
}
