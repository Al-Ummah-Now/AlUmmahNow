'use client';

/**
 * Design › Your images: the channel's image library for its background and Home blocks (24 images,
 * JPEG, PNG or WebP up to 5 MB). Each upload carries its description (alt text) and is checked before
 * visitors see it (pending, then approved or rejected). Deleting is permanent, so it asks first (a
 * confirm, not an Undo: the file is removed from the CDN). Where the design uses an image, it says so.
 */

import React, { useId, useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import { Trash2 } from '@/components/ui/lucide-legacy-icons';
import {
  CHANNEL_DESIGN_IMAGE_ALT_MAX, CHANNEL_DESIGN_IMAGE_MAX_BYTES, CHANNEL_DESIGN_IMAGE_TYPES, CHANNEL_DESIGN_MAX_IMAGES, fillTemplate, type DesignStudioTranslations,
} from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog';
import { DesignRequestError, deleteDesignImage, uploadDesignImage, type DesignImage } from '@/lib/studio/design-client';
import { StatusBadge, Thumb, imageName } from './ImagePicker';

type Text = DesignStudioTranslations;
const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);
const field = 'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** What a failed upload says: the limit, the file's size or type (from the API's detail), or try again. */
function uploadError(error: unknown, text: Text, locale: string): string {
  if (!(error instanceof DesignRequestError)) return text.imagesUploadFailed;
  if (error.code === 'channel_design_image_limit') return fillTemplate(locale, text.imagesLimit, { max: CHANNEL_DESIGN_MAX_IMAGES });
  if (error.code !== 'invalid_channel_design_image') return text.imagesUploadFailed;
  if (error.detail === 'size') return text.imagesTooLarge;
  return error.detail === 'type' ? text.imagesWrongType : text.imagesUploadFailed;
}

/** The image's own size (the page reserves its box); null where the browser can't read it. */
async function sizeOf(file: File): Promise<{ width: number; height: number } | null> {
  try {
    if (typeof createImageBitmap !== 'function') return null;
    const bitmap = await createImageBitmap(file);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close?.();
    return size;
  } catch {
    return null;
  }
}

interface Props {
  channelId: string;
  images: DesignImage[];
  onImagesChange: (update: (images: DesignImage[]) => DesignImage[]) => void;
  /** Ids the draft uses (background, blocks) */
  inUse: ReadonlySet<string>;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  text: Text;
  locale: 'en' | 'ar';
  /** The file input's id (the background's "Upload an image" focuses it) */
  fileInputId: string;
}

export function ImageLibrary({ channelId, images, onImagesChange, inUse, confirm, text, locale, fileInputId }: Props) {
  const [file, setFile] = useState<File | null>(null);
  const [alt, setAlt] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const altId = useId();
  const full = images.length >= CHANNEL_DESIGN_MAX_IMAGES;

  const pick = (next: File | null) => {
    setError(null);
    if (next && !(CHANNEL_DESIGN_IMAGE_TYPES as readonly string[]).includes(next.type)) setError(text.imagesWrongType);
    else if (next && next.size <= 0) setError(text.imagesEmptyFile);
    else if (next && next.size > CHANNEL_DESIGN_IMAGE_MAX_BYTES) setError(text.imagesTooLarge);
    setFile(next);
  };

  const upload = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!file || error || full || busy) return;
    setBusy(true);
    try {
      const size = await sizeOf(file);
      const image = await uploadDesignImage(channelId, file, { alt: alt.trim(), width: size?.width, height: size?.height });
      onImagesChange((list) => [...list.filter((i) => i.id !== image.id), image]);
      setFile(null);
      setAlt('');
      if (fileRef.current) fileRef.current.value = '';
      setAnnouncement(text.imagesUploaded);
    } catch (e) {
      setError(uploadError(e, text, locale));
    } finally {
      setBusy(false);
    }
  };

  /**
   * After a delete, the button that opened the dialog is gone: focus moves to the next image's Delete (the
   * previous one at the end), or to the upload field when none is left, never to the page's start.
   */
  const focusAfterDelete = (index: number) => {
    requestAnimationFrame(() => {
      const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('[data-testid="design-image-delete"]');
      const target = buttons?.length ? buttons[Math.min(index, buttons.length - 1)] : fileRef.current;
      target?.focus();
    });
  };

  const remove = async (image: DesignImage) => {
    const index = images.findIndex((i) => i.id === image.id);
    const ok = await confirm({
      title: text.imagesDeleteTitle,
      description: text.imagesDeleteBody,
      confirmLabel: text.imagesDelete,
      cancelLabel: text.cancel,
      danger: true,
      testId: 'design-image-delete-dialog',
    });
    if (!ok) return;
    setDeleting(image.id);
    setError(null);
    try {
      await deleteDesignImage(channelId, image.id);
      onImagesChange((list) => list.filter((i) => i.id !== image.id));
      setAnnouncement(text.imagesDeleted);
      focusAfterDelete(index);
    } catch (e) {
      // Already gone (another tab): it is gone here too
      if (e instanceof DesignRequestError && e.status === 404) {
        onImagesChange((list) => list.filter((i) => i.id !== image.id));
        focusAfterDelete(index);
      } else setError(text.imagesDeleteFailed);
    } finally {
      setDeleting(null);
    }
  };

  return (
    <section aria-labelledby="design-images-heading" className="space-y-3" data-testid="design-images">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 id="design-images-heading" className="text-base font-semibold text-foreground">{text.imagesHeading}</h3>
        <p className="text-sm text-muted-foreground" data-testid="design-images-count">{fillTemplate(locale, text.imagesCount, { count: images.length, max: CHANNEL_DESIGN_MAX_IMAGES })}</p>
      </div>
      <p className="text-sm text-muted-foreground">{text.imagesHelp}</p>
      <p className="sr-only" role="status" aria-live="polite" data-testid="design-images-status">{announcement}</p>

      {full ? (
        <p className="rounded-lg border border-border p-3 text-sm text-foreground" data-testid="design-images-limit">{fillTemplate(locale, text.imagesLimit, { max: CHANNEL_DESIGN_MAX_IMAGES })}</p>
      ) : (
        <form className="space-y-3 rounded-lg border border-border p-3" onSubmit={(e) => void upload(e)} data-testid="design-images-upload">
          <div className="space-y-1">
            <label htmlFor={fileInputId} className="block text-sm font-medium text-foreground">{text.imagesUpload}</label>
            <input
              ref={fileRef}
              id={fileInputId}
              type="file"
              accept={CHANNEL_DESIGN_IMAGE_TYPES.join(',')}
              onChange={(e) => pick(e.target.files?.[0] ?? null)}
              aria-describedby={`${altId}-types`}
              className="block w-full text-sm text-foreground file:me-3 file:min-h-11 file:cursor-pointer file:rounded-lg file:border file:border-border file:bg-background file:px-3 file:text-sm file:text-foreground"
              data-testid="design-images-file"
            />
            <p id={`${altId}-types`} className="text-xs text-muted-foreground">{text.imagesTypes}</p>
          </div>
          <div className="space-y-1">
            <label htmlFor={altId} className="block text-sm font-medium text-foreground">{text.imagesAlt}</label>
            <input
              id={altId}
              type="text"
              dir="auto"
              value={alt}
              maxLength={CHANNEL_DESIGN_IMAGE_ALT_MAX}
              placeholder={text.imagesAltPlaceholder}
              onChange={(e) => setAlt(e.target.value)}
              aria-describedby={`${altId}-help`}
              className={field}
              data-testid="design-images-alt"
            />
            <p id={`${altId}-help`} className="text-xs text-muted-foreground">{text.imagesAltHelp}</p>
          </div>
          <Button type="submit" variant="outline" className="min-h-11" disabled={!file || !!error || busy} data-testid="design-images-submit">
            <Upload aria-hidden="true" className="h-4 w-4" />
            <span>{busy ? text.imagesUploading : text.imagesUpload}</span>
          </Button>
        </form>
      )}
      {error && <p role="alert" className="text-sm text-[var(--fanous-color-error-text)]" data-testid="design-images-error">{error}</p>}

      {images.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="design-images-empty">{text.imagesEmpty}</p>
      ) : (
        <ul ref={listRef} className="grid grid-cols-2 gap-3 sm:grid-cols-3" data-testid="design-images-list">
          {images.map((image) => {
            const name = imageName(image, images, text, locale);
            return (
              <li key={image.id} className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-2" data-testid="design-image" data-status={image.status}>
                <Thumb image={image} className="aspect-[4/3] w-full rounded-md" />
                <p className="own-dir truncate text-xs text-foreground" dir="auto" title={name}>{name}</p>
                <div className="flex flex-wrap gap-1">
                  <StatusBadge image={image} text={text} />
                  {inUse.has(image.id) && <span className="inline-flex items-center rounded-full border border-border px-2 py-0.5 text-xs font-medium text-foreground" data-testid="design-image-in-use">{text.imagesInUse}</span>}
                </div>
                {image.status === 'rejected' && <p className="text-xs text-muted-foreground">{text.imagesRejectedHelp}</p>}
                <Button
                  type="button"
                  variant="ghost"
                  className="mt-auto min-h-11 justify-start"
                  onClick={() => void remove(image)}
                  disabled={deleting === image.id}
                  aria-label={fill(text.imagesDeleteNamed, { name })}
                  data-testid="design-image-delete"
                >
                  <Trash2 aria-hidden="true" className="h-4 w-4" />
                  <span>{text.imagesDelete}</span>
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
