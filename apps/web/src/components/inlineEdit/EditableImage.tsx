'use client';

/**
 * Makes a banner or avatar changeable (and optionally removable) where it is
 * shown. Picking a file opens the crop dialog and sends the cropped image to
 * `onUpload`. Keeping Change enabled while uploading matches the queued
 * photo-upload contract (`usePhotoUploads`: last picked file wins).
 */

import React, { useId, useRef, useState } from 'react';
import { Camera, Loader2, Trash2 } from 'lucide-react';
import ImageCropDialog from '@/components/ImageCropDialog';
import { cn } from '@/lib/utils';

interface EditableImageProps {
  kind: 'avatar' | 'cover';
  editable: boolean;
  /** Accessible name and visible chip text, e.g. "Change banner" */
  label: string;
  onUpload: (file: File) => Promise<void> | void;
  uploading?: boolean;
  uploadingLabel?: string;
  /** Optional remove action when an image is present (guarded by in-app confirm in caller) */
  onRemove?: () => void;
  removeLabel?: string;
  removeTestId?: string;
  children: React.ReactNode;
  className?: string;
  /** Show the label next to the camera (banners); avatars show only the icon */
  showLabel?: boolean;
  testId?: string;
  inputId?: string;
  inputTestId?: string;
  changeTestId?: string;
}

export function EditableImage({
  kind,
  editable,
  label,
  onUpload,
  uploading = false,
  uploadingLabel,
  onRemove,
  removeLabel,
  removeTestId,
  children,
  className,
  showLabel = kind === 'cover',
  testId,
  inputId,
  inputTestId,
  changeTestId,
}: EditableImageProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const generatedId = useId();
  const resolvedInputId = inputId ?? generatedId;
  const [picked, setPicked] = useState<File | null>(null);

  if (!editable) {
    return (
      <div className={className} data-testid={testId}>
        {children}
      </div>
    );
  }

  return (
    <div className={cn('relative group/image', className)} data-testid={testId}>
      {children}
      {/* A label for the file input, so Change opens the picker before the page has hydrated too.
          Once it has, the click goes through inputRef (one picker per press), and Enter/Space work. */}
      <label
        htmlFor={resolvedInputId}
        role="button"
        tabIndex={0}
        onClick={(e) => {
          e.preventDefault();
          inputRef.current?.click();
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          inputRef.current?.click();
        }}
        aria-label={label}
        aria-busy={uploading}
        className={cn(
          'absolute inset-0 w-full h-full flex cursor-pointer',
          kind === 'cover' ? 'items-end justify-end p-3 sm:p-4' : 'items-end justify-end',
          'bg-transparent hover:bg-[var(--aun-scrim)]/40 focus-visible:bg-[var(--aun-scrim)]/40 transition-colors',
          kind === 'avatar' && 'rounded-full'
        )}
        data-testid={changeTestId ?? (testId ? `${testId}-change` : undefined)}
      >
        <span
          className={cn(
            'inline-flex items-center gap-2 rounded-full bg-[var(--aun-glass-panel-surface,var(--popover))] text-foreground shadow-lg backdrop-blur-md',
            'ring-1 ring-border group-hover/image:ring-[var(--inline-edit-ring)]',
            showLabel ? 'px-3.5 py-2 text-sm font-medium min-h-10' : 'w-9 h-9 justify-center'
          )}
        >
          {uploading ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Camera className="w-4 h-4" aria-hidden="true" />}
          {showLabel && <span>{uploading && uploadingLabel ? uploadingLabel : label}</span>}
        </span>
      </label>
      {onRemove && removeLabel && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          disabled={uploading}
          aria-label={removeLabel}
          className={cn(
            'absolute z-10 inline-flex items-center justify-center rounded-full bg-[var(--aun-glass-panel-surface,var(--popover))] text-foreground shadow-lg backdrop-blur-md',
            'ring-1 ring-border hover:border-[var(--inline-edit-ring)] disabled:opacity-50 disabled:cursor-not-allowed',
            kind === 'cover' ? 'top-3 end-3 min-h-10 px-3 gap-1.5 text-sm font-medium' : '-bottom-1 -start-1 w-9 h-9'
          )}
          data-testid={removeTestId ?? (testId ? `${testId}-remove` : undefined)}
        >
          <Trash2 className="w-4 h-4" aria-hidden="true" />
          {kind === 'cover' && <span className="hidden sm:inline">{removeLabel}</span>}
        </button>
      )}
      {uploading && (
        <div
          className={cn('absolute inset-0 bg-[var(--aun-scrim)] opacity-60 pointer-events-none', kind === 'avatar' && 'rounded-full')}
          aria-hidden="true"
        />
      )}
      <input
        ref={inputRef}
        id={resolvedInputId}
        type="file"
        accept="image/*"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) setPicked(file);
        }}
        data-testid={inputTestId ?? (testId ? `${testId}-input` : undefined)}
      />
      <ImageCropDialog
        file={picked}
        kind={kind}
        onCancel={() => setPicked(null)}
        onApply={(cropped) => {
          setPicked(null);
          void onUpload(cropped);
        }}
      />
    </div>
  );
}

export default EditableImage;
