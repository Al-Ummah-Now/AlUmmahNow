'use client';

/**
 * Design › Colour palette: the page's own colours per mode (background, cards, primary, secondary,
 * text). Each colour is a picker and a hex field; "The theme's" puts the theme's colour back. Under
 * them, the readability the visitor gets, worked out live by the same derivation the publish job runs:
 * text on the page and on the cards, links, button text and text over the background image. A colour
 * the derivation had to move says so ("Adjusted for readability").
 */

import React, { useEffect, useId, useState } from 'react';
import { AlertTriangle, Check } from 'lucide-react';
import {
  CHANNEL_DESIGN_HEX_EXAMPLE, CHANNEL_PALETTE_KEYS, formatInteger, formatNumber, type ChannelDesignPalette, type ChannelModePalette, type ChannelPaletteKey, type DesignStudioTranslations,
} from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { shownColours, type DesignDerivation } from './DesignPreview';

type Text = DesignStudioTranslations;
type Mode = 'light' | 'dark';
const HEX = /^#[0-9a-fA-F]{6}$/;
const AA = 4.5;
const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);

const LABEL: Record<ChannelPaletteKey, { title: keyof Text; help: keyof Text; role: string; token: string }> = {
  background: { title: 'paletteBackground', help: 'paletteBackgroundHelp', role: 'background', token: 'background' },
  surface: { title: 'paletteSurface', help: 'paletteSurfaceHelp', role: 'surface', token: 'surface' },
  primary: { title: 'palettePrimary', help: 'palettePrimaryHelp', role: 'primary', token: 'primary' },
  secondary: { title: 'paletteSecondary', help: 'paletteSecondaryHelp', role: 'secondary', token: 'secondary' },
  text: { title: 'paletteText', help: 'paletteTextHelp', role: 'textPrimary', token: 'textPrimary' },
};

/** The palette without empty modes and colours; null when nothing is chosen. */
export function cleanPalette(palette: ChannelDesignPalette | null | undefined): ChannelDesignPalette | null {
  const out: ChannelDesignPalette = {};
  for (const mode of ['light', 'dark'] as const) {
    const p = palette?.[mode];
    const kept = Object.fromEntries(CHANNEL_PALETTE_KEYS.flatMap((k) => (p?.[k] && HEX.test(p[k]!) ? [[k, p[k]!.toLowerCase()]] : []))) as ChannelModePalette;
    if (Object.keys(kept).length) out[mode] = kept;
  }
  return Object.keys(out).length ? out : null;
}

interface Props {
  palette: ChannelDesignPalette | null | undefined;
  modes: Mode[];
  onChange: (palette: ChannelDesignPalette | null, coalesce?: string) => void;
  brand: { primary: string; secondary: string } | null;
  derived: DesignDerivation | null;
  text: Text;
  locale: 'en' | 'ar';
}

export function PaletteEditor({ palette, modes, onChange, brand, derived, text, locale }: Props) {
  const [chosenMode, setMode] = useState<Mode>(modes[0]);
  const mode = modes.includes(chosenMode) ? chosenMode : modes[0];
  const modeName = (m: Mode) => (m === 'light' ? text.paletteLight : text.paletteDark);
  const current = palette?.[mode] ?? {};
  const set = (key: ChannelPaletteKey, value: string | null, coalesce?: string) =>
    onChange(cleanPalette({ ...palette, [mode]: { ...current, [key]: value } }), coalesce);
  const brandOk = brand && HEX.test(brand.primary) && HEX.test(brand.secondary);
  const theme = derived?.colors[mode].roles as Record<string, string> | undefined;
  const tokens = derived?.design.tokens[mode] as unknown as Record<string, string> | undefined;

  return (
    <fieldset className="min-w-0 space-y-3" data-testid="design-palette">
      <legend className="text-base font-semibold text-foreground">{text.paletteHeading}</legend>
      <p className="text-sm text-muted-foreground">{text.paletteHelp}</p>

      {modes.length > 1 && (
        <div className="inline-flex rounded-lg border border-border p-1" role="group" aria-label={text.paletteHeading}>
          {modes.map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
              className="min-h-11 rounded-md px-4 text-sm font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-muted aria-pressed:text-foreground"
              data-testid={`design-palette-mode-${m}`}
            >
              {modeName(m)}
            </button>
          ))}
        </div>
      )}

      <div className="space-y-3" data-testid={`design-palette-${mode}`}>
        {CHANNEL_PALETTE_KEYS.map((key) => {
          const chosen = current[key] ?? null;
          const shown = tokens?.[LABEL[key].token];
          const adjusted = !!chosen && !!shown && shown.toLowerCase() !== chosen.toLowerCase() && !derived?.design.fellBack.includes(mode);
          return (
            <ColourRow
              key={`${mode}-${key}`}
              label={text[LABEL[key].title]}
              help={text[LABEL[key].help]}
              aria={fill(text.paletteColourLabel, { colour: text[LABEL[key].title], mode: modeName(mode) })}
              hexAria={fill(text.paletteHexLabel, { colour: text[LABEL[key].title], mode: modeName(mode) })}
              value={chosen}
              themeValue={theme?.[LABEL[key].role] ?? null}
              onChange={(v, typing) => set(key, v, typing ? `palette:${mode}:${key}` : undefined)}
              resetLabel={fill(text.paletteUseTheme, { colour: text[LABEL[key].title] })}
              adjusted={adjusted ? fill(text.paletteAdjusted, { colour: text[LABEL[key].title] }) : null}
              invalidText={text.colourHexInvalid}
              themeText={text.paletteThemeValue}
              testId={`design-palette-${key}`}
            />
          );
        })}
      </div>

      <div className="flex flex-wrap gap-2">
        {brandOk && (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            title={text.paletteApplyBrandKitHelp}
            onClick={() => onChange(cleanPalette({ ...palette, ...Object.fromEntries(modes.map((m) => [m, { ...palette?.[m], primary: brand!.primary, secondary: brand!.secondary }])) }))}
            data-testid="design-palette-brand"
          >
            {text.paletteApplyBrandKit}
          </Button>
        )}
        <Button type="button" variant="ghost" className="min-h-11" disabled={!palette?.[mode]} onClick={() => onChange(cleanPalette({ ...palette, [mode]: null }))} data-testid="design-palette-reset-mode">
          {fill(text.paletteResetMode, { mode: modeName(mode) })}
        </Button>
        {modes.length > 1 && (
          <Button type="button" variant="ghost" className="min-h-11" disabled={!palette} onClick={() => onChange(null)} data-testid="design-palette-reset-all">{text.paletteResetAll}</Button>
        )}
      </div>

      {derived && <Readout derived={derived} mode={mode} text={text} locale={locale} />}
    </fieldset>
  );
}

function ColourRow({ label, help, aria, hexAria, value, themeValue, onChange, resetLabel, adjusted, invalidText, themeText, testId }: {
  label: string; help: string; aria: string; hexAria: string; value: string | null; themeValue: string | null; onChange: (value: string | null, typing?: boolean) => void;
  resetLabel: string; adjusted: string | null; invalidText: string; themeText: string; testId: string;
}) {
  const id = useId();
  const [raw, setRaw] = useState(value ?? '');
  useEffect(() => { setRaw(value ?? ''); }, [value]);
  const invalid = raw !== '' && !HEX.test(raw);
  const themeHex = themeValue && HEX.test(themeValue) ? themeValue.toLowerCase() : null;
  const swatch = value ?? themeHex ?? CHANNEL_DESIGN_HEX_EXAMPLE;
  const usingTheme = value === null;
  // Every row has the same three controls in the same place: the swatch, the hex field, then "The
  // theme's". On the theme's colour the hex field shows that colour as a muted placeholder and the
  // button is pressed; typing a hex or picking a colour sets the channel's own and releases it.
  return (
    <div className="space-y-1 rounded-lg border border-border p-3" data-testid={testId} data-theme-colour={usingTheme || undefined}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 basis-40">
          <p id={`${id}-label`} className="text-sm font-medium text-foreground">{label}</p>
          <p id={`${id}-help`} className="text-xs text-muted-foreground">{help}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <input
            type="color"
            value={swatch.toLowerCase()}
            aria-label={aria}
            aria-describedby={`${id}-help`}
            onChange={(e) => onChange(e.target.value.toLowerCase(), true)}
            className="h-11 w-14 shrink-0 cursor-pointer rounded-lg border border-border bg-background p-1"
            data-testid={`${testId}-picker`}
          />
          <input
            type="text"
            dir="ltr"
            value={raw}
            maxLength={7}
            placeholder={themeHex ?? CHANNEL_DESIGN_HEX_EXAMPLE}
            aria-label={hexAria}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? `${id}-error` : `${id}-help`}
            onChange={(e) => {
              const next = e.target.value.trim();
              setRaw(next);
              if (HEX.test(next)) onChange(next.toLowerCase(), true);
              else if (next === '') onChange(null);
            }}
            className="h-11 w-28 shrink-0 rounded-lg border border-border bg-background px-3 font-mono text-sm text-foreground placeholder:text-muted-foreground"
            data-testid={`${testId}-hex`}
          />
          <Button
            type="button"
            variant="outline"
            aria-pressed={usingTheme}
            onClick={() => { if (!usingTheme) onChange(null); }}
            aria-label={resetLabel}
            className="min-h-11 shrink-0 gap-1.5 aria-pressed:border-[var(--fanous-color-primary)] aria-pressed:bg-muted aria-pressed:text-foreground"
            data-testid={`${testId}-reset`}
          >
            {usingTheme && <Check aria-hidden="true" className="h-4 w-4" />}
            {themeText}
          </Button>
        </div>
      </div>
      {invalid && <p id={`${id}-error`} className="text-xs text-[var(--fanous-color-error-text)]">{invalidText}</p>}
      {adjusted && <p className="text-xs text-muted-foreground" data-testid={`${testId}-adjusted`}>{adjusted}</p>}
    </div>
  );
}

/** The readability the visitor gets in this mode, worked out from the derived colours. */
function Readout({ derived, mode, text, locale }: { derived: DesignDerivation; mode: Mode; text: Text; locale: 'en' | 'ar' }) {
  const ratioOf = derived.lib.contrastRatio;
  const c = shownColours(derived, mode);
  const checks = derived.design.checks[mode] ?? [];
  const worst = (bg: string, fg?: string) => {
    const list = checks.filter((x) => x.bg === bg && (!fg || x.fg === fg));
    return list.length ? Math.min(...list.map((x) => x.ratio)) : null;
  };
  const rows: { key: string; label: string; ratio: number }[] = [
    { key: 'text-page', label: text.readoutTextPage, ratio: ratioOf(c.text, c.background) },
    { key: 'text-cards', label: text.readoutTextCards, ratio: worst('card', 'textPrimary') ?? ratioOf(c.text, c.surface) },
    { key: 'links', label: text.readoutLinks, ratio: Math.min(ratioOf(c.link, c.background), worst('card', 'link') ?? ratioOf(c.link, c.surface)) },
    { key: 'buttons', label: text.readoutButtons, ratio: ratioOf(c.onPrimary, c.primary) },
  ];
  const image = worst('backdrop');
  if (image !== null) rows.push({ key: 'image', label: text.readoutImage, ratio: image });
  const shown = (n: number) => formatNumber(locale, Math.floor(n * 10) / 10, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return (
    <div className="space-y-2 rounded-lg border border-border p-3" data-testid={`design-readout-${mode}`}>
      <p className="text-sm font-medium text-foreground">{text.readoutHeading}</p>
      <p className="text-xs text-muted-foreground">{text.readoutHelp}</p>
      <ul className="space-y-1 text-sm">
        {rows.map((row) => {
          const pass = row.ratio >= AA - 1e-9;
          return (
            <li key={row.key} className="flex items-center gap-2" data-testid={`design-readout-${row.key}`} data-pass={pass}>
              {pass
                ? <Check aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--fanous-color-success-text,currentColor)]" />
                : <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--fanous-color-error-text,currentColor)]" />}
              <span className="min-w-0 flex-1 text-foreground">{row.label}</span>
              <span className={cn('shrink-0', pass ? 'text-muted-foreground' : 'text-[var(--fanous-color-error-text)]')}>
                <Ratio template={text.readoutRatio} ratio={shown(row.ratio)} min={shown(AA)} one={formatInteger(locale, 1)} />
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** "{ratio}:{one} (needs {min}:{one})" with each ratio isolated, so in Arabic the parentheses and the
 *  colon stay where they belong instead of being reordered by the surrounding right-to-left text. */
function Ratio({ template, ratio, min, one }: { template: string; ratio: string; min: string; one: string }) {
  return (
    <>
      {template.split(/(\{ratio\}:\{one\}|\{min\}:\{one\})/).map((part, i) =>
        part === '{ratio}:{one}' ? <bdi key={i} dir="ltr">{`${ratio}:${one}`}</bdi>
          : part === '{min}:{one}' ? <bdi key={i} dir="ltr">{`${min}:${one}`}</bdi>
            : <React.Fragment key={i}>{fill(part, { ratio, min, one })}</React.Fragment>)}
    </>
  );
}
