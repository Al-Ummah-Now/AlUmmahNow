'use client';

/**
 * Design › Background image: one of the channel's images behind its pages, per mode, with its fit,
 * strength and position. The image sits under the page colour; the strength is lowered where needed so
 * every text colour stays readable over it, and the editor says so. An image still being checked is
 * shown to visitors once approved.
 */

import React, { useId } from 'react';
import {
  CHANNEL_BACKDROP_FITS, CHANNEL_BACKDROP_OPACITY, CHANNEL_BACKDROP_POSITIONS, formatInteger,
  type ChannelBackdropFit, type ChannelBackdropPosition, type ChannelDesignBackdrop, type ChannelDesignBackdropImage, type DesignStudioTranslations,
} from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { ThemedSelectField } from '@/components/ui/ThemedSelectField';
import type { DesignImage } from '@/lib/studio/design-client';
import { ImageField } from './ImagePicker';
import type { DesignDerivation } from './DesignPreview';

type Text = DesignStudioTranslations;
type Mode = 'light' | 'dark';
const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);
const capital = (v: string) => `${v.charAt(0).toUpperCase()}${v.slice(1)}`;
const same = (a: ChannelDesignBackdropImage | null | undefined, b: ChannelDesignBackdropImage | null | undefined) => !!a && !!b && JSON.stringify(a) === JSON.stringify(b);

/** The backdrop without empty modes; null when no mode has an image. */
export function cleanBackdrop(backdrop: ChannelDesignBackdrop | null | undefined): ChannelDesignBackdrop | null {
  const out: ChannelDesignBackdrop = {};
  if (backdrop?.light?.imageId) out.light = backdrop.light;
  if (backdrop?.dark?.imageId) out.dark = backdrop.dark;
  return out.light || out.dark ? out : null;
}

interface Props {
  backdrop: ChannelDesignBackdrop | null | undefined;
  modes: Mode[];
  onChange: (backdrop: ChannelDesignBackdrop | null, coalesce?: string) => void;
  images: readonly DesignImage[];
  derived: DesignDerivation | null;
  text: Text;
  locale: 'en' | 'ar';
  /** Takes the person to the library's upload (no image to choose yet) */
  onUpload: () => void;
}

export function BackdropEditor({ backdrop, modes, onChange, images, derived, text, locale, onUpload }: Props) {
  const both = modes.length === 2;
  const shared = both && same(backdrop?.light, backdrop?.dark);
  const setMode = (mode: Mode, value: ChannelDesignBackdropImage | null, coalesce?: string) => {
    const next: ChannelDesignBackdrop = { ...backdrop, [mode]: value };
    // One image for both modes: the dark side follows the light one
    if (shared && mode === 'light') next.dark = value;
    onChange(cleanBackdrop(next), coalesce);
  };
  const choosable = images.some((i) => i.status !== 'rejected');

  return (
    <fieldset className="min-w-0 space-y-3" data-testid="design-backdrop">
      <legend className="text-base font-semibold text-foreground">{text.backdropHeading}</legend>
      <p className="text-sm text-muted-foreground">{text.backdropHelp}</p>
      {!choosable && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-muted-foreground">{text.backdropNone}</p>
          <Button type="button" variant="outline" className="min-h-11" onClick={onUpload} data-testid="design-backdrop-upload">{text.backdropUpload}</Button>
        </div>
      )}
      {modes.map((mode) => {
        if (mode === 'dark' && shared) return null;
        return (
          <ModeBackdrop
            key={mode}
            mode={mode}
            title={both ? (mode === 'light' ? text.backdropLight : text.backdropDark) : null}
            value={backdrop?.[mode] ?? null}
            onChange={(v, coalesce) => setMode(mode, v, coalesce)}
            images={images}
            shown={derived?.design.backdropOpacity[mode]}
            text={text}
            locale={locale}
          />
        );
      })}
      {both && backdrop?.light?.imageId && (
        <label className="flex min-h-11 items-center gap-3 text-sm text-foreground">
          <input
            type="checkbox"
            checked={shared}
            onChange={(e) => onChange(cleanBackdrop({ ...backdrop, dark: e.target.checked ? { ...backdrop.light! } : null }))}
            className="h-5 w-5"
            data-testid="design-backdrop-same"
          />
          {text.backdropSameForDark}
        </label>
      )}
    </fieldset>
  );
}

function ModeBackdrop({ mode, title, value, onChange, images, shown, text, locale }: {
  mode: Mode; title: string | null; value: ChannelDesignBackdropImage | null; onChange: (v: ChannelDesignBackdropImage | null, coalesce?: string) => void;
  images: readonly DesignImage[]; shown: number | undefined; text: Text; locale: 'en' | 'ar';
}) {
  const id = useId();
  const image = value ? images.find((i) => i.id === value.imageId) : undefined;
  const percent = (n: number) => fill(text.backdropOpacityValue, { percent: formatInteger(locale, Math.round(n * 100)) });
  // 0: no strength keeps text readable, so the image is left out of this mode (publish drops it)
  const hidden = !!value && shown === 0;
  const lowered = !!value && typeof shown === 'number' && shown > 0 && shown < value.opacity - 0.005;
  const body = (
    <div className="space-y-3" data-testid={`design-backdrop-${mode}`}>
      <ImageField
        label={text.fieldImage}
        value={value?.imageId ?? null}
        onChange={(imageId) => onChange(imageId ? { imageId, fit: value?.fit ?? 'cover', opacity: value?.opacity ?? CHANNEL_BACKDROP_OPACITY.default, position: value?.position ?? 'center' } : null)}
        clearLabel={text.backdropRemove}
        testId={`design-backdrop-${mode}-image`}
      />
      {value && (
        <>
          {image?.status === 'pending' && <p className="text-xs text-muted-foreground" data-testid={`design-backdrop-${mode}-pending`}>{text.backdropPending}</p>}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor={`${id}-fit`} className="block text-sm font-medium text-foreground">{text.backdropFit}</label>
              <ThemedSelectField className="w-full" id={`${id}-fit`} value={value.fit} onChange={(e) => onChange({ ...value, fit: e.target.value as ChannelBackdropFit })} data-testid={`design-backdrop-${mode}-fit`}>
                {CHANNEL_BACKDROP_FITS.map((f) => <option key={f} value={f}>{text[`backdropFit${capital(f)}` as keyof Text]}</option>)}
              </ThemedSelectField>
            </div>
            <div className="space-y-1">
              <label htmlFor={`${id}-position`} className="block text-sm font-medium text-foreground">{text.backdropPosition}</label>
              <ThemedSelectField className="w-full" id={`${id}-position`} value={value.position ?? 'center'} onChange={(e) => onChange({ ...value, position: e.target.value as ChannelBackdropPosition })} data-testid={`design-backdrop-${mode}-position`}>
                {CHANNEL_BACKDROP_POSITIONS.map((p) => <option key={p} value={p}>{text[`backdropPosition${capital(p)}` as keyof Text]}</option>)}
              </ThemedSelectField>
            </div>
          </div>
          <div className="space-y-1">
            <div className="flex items-baseline justify-between gap-2">
              <label htmlFor={`${id}-opacity`} className="text-sm font-medium text-foreground">{text.backdropOpacity}</label>
              <output htmlFor={`${id}-opacity`} className="text-sm text-muted-foreground" data-testid={`design-backdrop-${mode}-opacity-value`}>{percent(value.opacity)}</output>
            </div>
            <input
              id={`${id}-opacity`}
              type="range"
              min={Math.round(CHANNEL_BACKDROP_OPACITY.min * 100)}
              max={Math.round(CHANNEL_BACKDROP_OPACITY.max * 100)}
              step={1}
              value={Math.round(value.opacity * 100)}
              aria-valuetext={percent(value.opacity)}
              onChange={(e) => onChange({ ...value, opacity: Number(e.target.value) / 100 }, `backdrop:${mode}:opacity`)}
              className="w-full accent-[var(--fanous-color-primary)]"
              data-testid={`design-backdrop-${mode}-opacity`}
            />
            {hidden && (
              <p className="text-xs text-muted-foreground" data-testid={`design-backdrop-${mode}-hidden`}>{text.backdropHidden}</p>
            )}
            {lowered && (
              <p className="text-xs text-muted-foreground" data-testid={`design-backdrop-${mode}-lowered`}>
                {fill(text.readoutLowered, { percent: formatInteger(locale, Math.round(shown! * 100)) })}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
  if (!title) return body;
  return (
    <div className="space-y-2 rounded-lg border border-border p-3">
      <p className="text-sm font-semibold text-foreground">{title}</p>
      {body}
    </div>
  );
}
