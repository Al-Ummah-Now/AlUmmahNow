'use client';

/** A stream's or premiere's thumbnail in its settings (#1891): picked and cropped to 16:9 here, stored by the page's Save. */
import { useEffect, useId, useRef, useState } from 'react';
import { ImageIcon } from 'lucide-react';
import { ThumbnailCropper, loadImageFile } from '@/components/VideoThumbnail/ThumbnailCropper';
import { FitImage } from '@/components/VideoThumbnail/FitImage';
import { Button } from '@/components/ui/button';
import { useFileDropZone } from '@/hooks/useFileDropZone';
import { useLanguage } from '@/hooks/useLanguage';
import { THUMBNAIL_ALLOWED_TYPES, validateThumbnailFile } from '@/lib/api/video-thumbnail-client';
import type { LiveStreamRow } from '@/lib/live/api';
import { shapesMatch, type Size } from '@/lib/utils/thumbnailCrop';

/** `file`: a new image to upload; `remove`: take the uploaded one off; null: as it is. */
export type ThumbnailChange = { file: File } | 'remove' | null;

const LIVE_SIZE: Size = { width: 1920, height: 1080 };

export function ThumbnailField({ stream, value, onChange, disabled }: { stream: LiveStreamRow; value: ThumbnailChange; onChange: (value: ThumbnailChange) => void; disabled: boolean }) {
  const { t } = useLanguage();
  const text = t.studio.live.apps;
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [crop, setCrop] = useState<{ url: string; size: Size; name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [broken, setBroken] = useState<string | null>(null);
  const file = value && value !== 'remove' ? value.file : null;
  useEffect(() => {
    if (!file) return setPreview(null);
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const premiere = stream.kind === 'premiere';
  const own = stream.thumbnailType === 'custom';
  const stored = value === 'remove' ? null : (stream.thumbnailUrl ?? null);
  const shown = file ? preview : stored === broken ? null : stored;

  const pick = async (picked: File) => {
    setError(null);
    const invalid = validateThumbnailFile(picked);
    if (invalid) return setError(invalid === 'too_large' ? t.video.thumbnailTooLarge : t.video.thumbnailInvalidType);
    try {
      const { url, size } = await loadImageFile(picked);
      // Cropped to 16:9 first, never stretched
      if (!shapesMatch(size, LIVE_SIZE)) return setCrop({ url, size, name: picked.name });
      URL.revokeObjectURL(url);
      onChange({ file: picked });
    } catch {
      setError(t.video.thumbnailInvalidType);
    }
  };
  const closeCrop = () => {
    if (crop) URL.revokeObjectURL(crop.url);
    setCrop(null);
  };
  const { isDragOver, dropZoneProps } = useFileDropZone({ disabled, onFile: (dropped) => void pick(dropped) });

  return (
    <div role="group" aria-labelledby={`${id}-label`} aria-describedby={`${id}-help`} className="grid gap-2" data-testid="studio-live-thumbnail">
      <span id={`${id}-label`} className="text-sm font-medium text-foreground">{text.thumbnail}</span>
      <div className="flex flex-wrap items-center gap-4">
        <div {...dropZoneProps} className={`relative aspect-video w-full max-w-64 overflow-hidden rounded-md border bg-muted ${isDragOver ? 'border-[var(--fanous-color-primary)]' : 'border-border'}`}>
          {shown
            ? <FitImage src={shown} alt={text.thumbnailAlt} sizes="256px" onError={() => setBroken(shown)} />
            : <span className="absolute inset-0 grid place-items-center text-muted-foreground"><ImageIcon size={28} aria-hidden="true" /></span>}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={disabled} className="min-h-11" onClick={() => input.current?.click()} data-testid="studio-live-thumbnail-pick">{shown && (own || file) ? text.thumbnailChange : text.thumbnailUpload}</Button>
          {file || value === 'remove'
            ? <Button type="button" variant="ghost" disabled={disabled} className="min-h-11" onClick={() => { setError(null); onChange(null); }} data-testid="studio-live-thumbnail-undo">{text.thumbnailUndo}</Button>
            : own && <Button type="button" variant="ghost" disabled={disabled} className="min-h-11" onClick={() => onChange('remove')} data-testid="studio-live-thumbnail-remove">{premiere ? text.thumbnailUseVideo : text.thumbnailRemove}</Button>}
        </div>
      </div>
      <p id={`${id}-help`} className="text-xs text-muted-foreground">{value === 'remove' && premiere ? text.thumbnailVideoNext : text.thumbnailHelp}</p>
      <p role="alert" className="text-sm text-[var(--fanous-color-error-text)] empty:hidden" data-testid="studio-live-thumbnail-error">{error}</p>
      <input ref={input} type="file" accept={THUMBNAIL_ALLOWED_TYPES.join(',')} className="hidden" tabIndex={-1} aria-hidden="true" data-testid="studio-live-thumbnail-file" onChange={(e) => { const picked = e.target.files?.[0]; e.target.value = ''; if (picked) void pick(picked); }} />
      {crop && <ThumbnailCropper open src={crop.url} image={crop.size} video={LIVE_SIZE} filename={crop.name} text={{ title: text.thumbnailCropTitle, help: text.thumbnailCropHelp }} onCancel={closeCrop} onConfirm={(cropped) => { closeCrop(); onChange({ file: cropped }); }} />}
    </div>
  );
}
