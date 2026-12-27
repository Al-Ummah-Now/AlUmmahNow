'use client';

/**
 * Choosing one of the channel's own images (Design › Your images) for the background or a Home block.
 * Never a URL or a raw id: the field shows the chosen image and opens a dialog of the library, as a
 * radio group (arrow keys move, Enter or Choose confirms). Rejected images can't be chosen; images
 * still being checked can, and visitors see them once approved.
 */

import React, { createContext, useContext, useEffect, useId, useState } from 'react';
import { ImageIcon } from 'lucide-react';
import { formatInteger, type DesignStudioTranslations } from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { DesignImage } from '@/lib/studio/design-client';
import { safeImageUrl } from '@/lib/channel-design/media';
import { cn } from '@/lib/utils';

type Text = DesignStudioTranslations;
const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);

interface ImagesContext {
  images: readonly DesignImage[];
  text: Text;
  locale: 'en' | 'ar';
}

const DesignImages = createContext<ImagesContext | null>(null);

/** The channel's library for every image field below it (the Design tab provides it). */
export function DesignImagesProvider({ value, children }: { value: ImagesContext; children: React.ReactNode }) {
  return <DesignImages.Provider value={value}>{children}</DesignImages.Provider>;
}

export function useDesignImages(): ImagesContext | null {
  return useContext(DesignImages);
}

/** An image's name in lists: its alt text, or "Image n" (its place in the library). */
export function imageName(image: DesignImage, images: readonly DesignImage[], text: Text, locale: 'en' | 'ar'): string {
  return image.alt.trim() || fill(text.imagesUntitled, { n: formatInteger(locale, images.indexOf(image) + 1) });
}

export function StatusBadge({ image, text }: { image: DesignImage; text: Text }) {
  if (image.status === 'approved') return null;
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium',
        image.status === 'rejected' ? 'border-[var(--fanous-color-error-text)] text-[var(--fanous-color-error-text)]' : 'border-border text-muted-foreground',
      )}
      data-testid={`design-image-status-${image.status}`}
    >
      {image.status === 'rejected' ? text.imagesRejected : text.imagesPending}
    </span>
  );
}

/** A thumbnail that never shows a rejected image (it may be one no one should see). */
export function Thumb({ image, className }: { image: DesignImage | undefined; className?: string }) {
  const src = image ? safeImageUrl(image.url) : null;
  if (!image || !src || image.status === 'rejected') {
    return (
      <span className={cn('flex items-center justify-center bg-muted text-muted-foreground', className)} aria-hidden="true">
        <ImageIcon className="h-5 w-5" />
      </span>
    );
  }
  // eslint-disable-next-line @next/next/no-img-element -- the channel's own CDN image, at thumbnail size
  return <img src={src} alt="" className={cn('object-cover', className)} loading="lazy" decoding="async" />;
}

interface FieldProps {
  label: string;
  /** The chosen channel image id, or null */
  value: string | null;
  onChange: (id: string | null) => void;
  /** Whether "No image" is offered (an image block needs one; a hero or backdrop can drop it) */
  clearable?: boolean;
  /** The clear button's words (default "No image") */
  clearLabel?: string;
  testId?: string;
}

/** The chosen image with Choose / Change image (and No image), opening the library dialog. */
export function ImageField({ label, value, onChange, clearable = true, clearLabel, testId = 'design-image-field' }: FieldProps) {
  const ctx = useDesignImages();
  const [open, setOpen] = useState(false);
  const labelId = useId();
  if (!ctx) return null;
  const { images, text, locale } = ctx;
  const chosen = value ? images.find((i) => i.id === value) : undefined;
  // An id no longer in the library (deleted, maybe in another tab): it can always be cleared, so the draft saves again
  const missing = !!value && !chosen;
  return (
    <div className="space-y-1" role="group" aria-labelledby={labelId} data-testid={testId}>
      <p id={labelId} className="text-sm font-medium text-foreground">{label}</p>
      <div className="flex flex-wrap items-center gap-3">
        <Thumb image={chosen} className="h-14 w-20 shrink-0 rounded-md border border-border" />
        <div className="min-w-0 flex-1 basis-32">
          <p className="own-dir truncate text-sm text-foreground" dir="auto" data-testid={`${testId}-name`}>
            {chosen ? imageName(chosen, images, text, locale) : missing ? text.imagesMissing : text.imagesNoneChosen}
          </p>
          {chosen && chosen.status !== 'approved' && <StatusBadge image={chosen} text={text} />}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" className="min-h-11" onClick={() => setOpen(true)} aria-describedby={labelId} data-testid={`${testId}-choose`}>
            {value ? text.imagesChange : text.imagesChoose}
          </Button>
          {(clearable || missing) && value && (
            <Button type="button" variant="ghost" className="min-h-11" onClick={() => onChange(null)} aria-describedby={labelId} data-testid={`${testId}-clear`}>{clearLabel ?? text.imagesClear}</Button>
          )}
        </div>
      </div>
      <ImagePickerDialog open={open} onOpenChange={setOpen} value={value} onChoose={(id) => { onChange(id); setOpen(false); }} />
    </div>
  );
}

export function ImagePickerDialog({ open, onOpenChange, value, onChoose }: { open: boolean; onOpenChange: (open: boolean) => void; value: string | null; onChoose: (id: string) => void }) {
  const ctx = useDesignImages();
  const [picked, setPicked] = useState<string | null>(value);
  const name = useId();
  useEffect(() => { if (open) setPicked(value); }, [open, value]);
  if (!ctx) return null;
  const { images, text, locale } = ctx;
  const choosable = images.filter((i) => i.status !== 'rejected');
  const pickedOk = !!picked && choosable.some((i) => i.id === picked);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] max-w-2xl overflow-y-auto" data-testid="design-image-picker">
        <DialogHeader>
          <DialogTitle>{text.imagesPickerTitle}</DialogTitle>
          <DialogDescription>{choosable.length ? text.imagesPickerHelp : text.imagesEmpty}</DialogDescription>
        </DialogHeader>
        {choosable.length > 0 && (
          <form
            id={`${name}-form`}
            onSubmit={(e) => { e.preventDefault(); if (pickedOk) onChoose(picked!); }}
          >
            <fieldset className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <legend className="sr-only">{text.imagesPickerTitle}</legend>
              {choosable.map((image) => (
                <label
                  key={image.id}
                  className="relative flex cursor-pointer flex-col gap-1 rounded-lg border border-border p-2 text-xs has-[:checked]:border-[var(--fanous-color-primary-edge)] has-[:checked]:ring-2 has-[:checked]:ring-[var(--fanous-color-primary-edge)] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
                  data-testid="design-image-option"
                >
                  <input
                    type="radio"
                    name={name}
                    value={image.id}
                    checked={picked === image.id}
                    onChange={() => setPicked(image.id)}
                    // Enter on a radio chooses it (browsers don't submit a form from a radio)
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); onChoose(image.id); } }}
                    className="sr-only"
                  />
                  <Thumb image={image} className="aspect-[4/3] w-full rounded-md" />
                  <span className="own-dir truncate text-foreground" dir="auto">{imageName(image, images, text, locale)}</span>
                  <StatusBadge image={image} text={text} />
                </label>
              ))}
            </fieldset>
          </form>
        )}
        <DialogFooter className="gap-2">
          <Button type="button" variant="ghost" className="min-h-11" onClick={() => onOpenChange(false)}>{text.cancel}</Button>
          {choosable.length > 0 && (
            <Button type="submit" form={`${name}-form`} className="min-h-11" disabled={!pickedOk} data-testid="design-image-picker-choose">{text.imagesChoose}</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
