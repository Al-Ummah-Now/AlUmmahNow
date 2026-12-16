'use client';

/**
 * Makes a banner or avatar changeable (and optionally removable) where it is
 * shown through a single entry point:
 * - With no image (`onRemove` omitted), pressing opens the file picker directly.
 * - With an image (`onRemove` + `removeLabel` provided), pressing opens a small
 *   action menu (Change / Remove). Remove invokes the caller's in-app confirm.
 * - Before hydration, the trigger is still a `<label htmlFor>` for the file input,
 *   so pressing it opens the picker immediately (35a4d5a73).
 *
 * Picking a file opens the crop dialog and sends the cropped image to `onUpload`.
 * Keeping Change enabled while uploading matches the queued photo-upload contract
 * (`usePhotoUploads`: last picked file wins).
 */

import React, { useId, useRef, useState } from 'react';
import { Camera, ChevronDown, Loader2 } from 'lucide-react';
import { Trash2 } from '@/components/ui/lucide-legacy-icons';
import ImageCropDialog from '@/components/ImageCropDialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';

interface EditableImageProps {
  kind: 'avatar' | 'cover';
  editable: boolean;
  /** Accessible name and visible chip text, e.g. "Change banner" */
  label: string;
  /** Menu item label for picking a new image when an image is present (defaults to `label`) */
  changeLabel?: string;
  onUpload: (file: File) => Promise<void> | void;
  uploading?: boolean;
  uploadingLabel?: string;
  /** Optional remove action when an image is present (guarded by in-app confirm in caller) */
  onRemove?: () => void;
  removeLabel?: string;
  removeTestId?: string;
  /** Explicit text direction for the action menu (falls back to document direction) */
  dir?: 'ltr' | 'rtl';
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
  changeLabel,
  onUpload,
  uploading = false,
  uploadingLabel,
  onRemove,
  removeLabel,
  removeTestId,
  dir,
  children,
  className,
  showLabel = kind === 'cover',
  testId,
  inputId,
  inputTestId,
  changeTestId,
}: EditableImageProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pointerHandledRef = useRef(false);
  const suppressCloseFocusRef = useRef(false);
  const generatedId = useId();
  const resolvedInputId = inputId ?? generatedId;
  const [picked, setPicked] = useState<File | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  if (!editable) {
    return (
      <div className={className} data-testid={testId}>
        {children}
      </div>
    );
  }

  const hasMenu = Boolean(onRemove && removeLabel);
  const isMenuOpen = hasMenu && menuOpen;
  const triggerTestId = changeTestId ?? (testId ? `${testId}-change` : undefined);
  const resolvedRemoveTestId = removeTestId ?? (testId ? `${testId}-remove` : undefined);

  const triggerClassName = cn(
    'group/trigger absolute inset-0 w-full h-full flex cursor-pointer items-end justify-end',
    'bg-transparent hover:bg-[var(--aun-scrim)]/40 focus-visible:bg-[var(--aun-scrim)]/40 data-[state=open]:bg-[var(--aun-scrim)]/40 transition-colors',
    'focus-visible:outline-none',
    kind === 'cover'
      ? 'p-3 sm:p-4 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--inline-edit-ring)]'
      : 'rounded-full focus-visible:ring-2 focus-visible:ring-[var(--inline-edit-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-background'
  );

  const badge = (
    <span
      className={cn(
        'inline-flex items-center gap-2 rounded-full bg-[var(--aun-glass-panel-surface,var(--popover))] text-foreground shadow-lg backdrop-blur-md',
        'ring-1 ring-border group-hover/image:ring-[var(--inline-edit-ring)] group-focus-visible/trigger:ring-2 group-focus-visible/trigger:ring-[var(--inline-edit-ring)]',
        showLabel ? 'px-3.5 py-2 text-sm font-medium min-h-10 leading-normal' : 'w-9 h-9 justify-center'
      )}
    >
      {uploading ? (
        <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
      ) : (
        <Camera className="w-4 h-4 shrink-0" aria-hidden="true" />
      )}
      {showLabel && <span>{uploading && uploadingLabel ? uploadingLabel : label}</span>}
      {showLabel && hasMenu && !uploading && <ChevronDown className="w-4 h-4 shrink-0 opacity-80" aria-hidden="true" />}
    </span>
  );

  return (
    <div className={cn('relative group/image', className)} data-testid={testId}>
      {children}
      {/* A label for the file input, so pressing opens the picker before the page has hydrated too.
          Once hydrated: without an image it clicks inputRef once; with an image it opens the menu. */}
      {hasMenu ? (
        <DropdownMenu open={isMenuOpen} onOpenChange={setMenuOpen} dir={dir} modal={false}>
          <DropdownMenuTrigger asChild>
            <label
              htmlFor={resolvedInputId}
              role="button"
              tabIndex={0}
              onPointerDown={(e) => {
                if (e.button === 0 && !e.ctrlKey) pointerHandledRef.current = true;
              }}
              onPointerCancel={() => {
                pointerHandledRef.current = false;
              }}
              onClick={(e) => {
                e.preventDefault();
                if (pointerHandledRef.current) {
                  pointerHandledRef.current = false;
                  return;
                }
                setMenuOpen((open) => !open);
              }}
              aria-label={label}
              aria-busy={uploading}
              className={triggerClassName}
              data-testid={triggerTestId}
            >
              {badge}
            </label>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            ref={menuRef}
            side="bottom"
            align={kind === 'avatar' ? 'start' : 'end'}
            sideOffset={6}
            alignOffset={kind === 'cover' ? 12 : 0}
            className="min-w-48"
            data-testid={testId ? `${testId}-menu` : undefined}
            onCloseAutoFocus={(e) => {
              if (suppressCloseFocusRef.current) {
                suppressCloseFocusRef.current = false;
                e.preventDefault();
                return;
              }
              // When another menu or dialog has already opened (or focus already moved outside this
              // menu while its close animation finishes), don't yank focus back and dismiss it.
              const active = document.activeElement;
              const anotherLayerOpen = Boolean(
                document.querySelector('[data-slot="dropdown-menu-content"][data-state="open"], [data-slot="alert-dialog-content"]')
              );
              if (anotherLayerOpen || (active && active !== document.body && !menuRef.current?.contains(active))) {
                e.preventDefault();
              }
            }}
          >
            <DropdownMenuItem
              className="cursor-pointer py-2 leading-normal"
              onSelect={() => {
                inputRef.current?.click();
              }}
              data-testid={testId ? `${testId}-menu-change` : undefined}
            >
              <Camera className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{changeLabel ?? label}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              disabled={uploading}
              className="cursor-pointer py-2 leading-normal"
              onSelect={() => {
                suppressCloseFocusRef.current = true;
                onRemove?.();
              }}
              data-testid={resolvedRemoveTestId}
            >
              <Trash2 className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{removeLabel}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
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
          className={triggerClassName}
          data-testid={triggerTestId}
        >
          {badge}
        </label>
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
