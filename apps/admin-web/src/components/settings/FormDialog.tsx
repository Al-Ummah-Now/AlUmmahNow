'use client';

/**
 * A form for one item (add a pin, edit a row, block an app) on a page that shows other things opens in a dialog, whose
 * Save is the dialog's end (owner 2026-12-20: a Save on the page itself is the end of that page). The form mounts when
 * the dialog opens, so it starts fresh each time; Escape, the close button and (until something is typed)
 * the backdrop close it.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useLanguage } from '@/i18n/I18nProvider';
import { FloatingListsContext } from '@/components/select/floating';
import { secondaryButtonClass } from '@/components/ui';

interface EditorDialogProps {
  title: ReactNode;
  testId: string;
  wide?: boolean;
  onClose: () => void;
  children: ReactNode;
}

/** The dialog itself, for a row's Edit button: render it while the row is being edited. */
export function EditorDialog({ title, testId, wide = false, onClose, children }: EditorDialogProps) {
  const { t } = useLanguage();
  const ids = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const typed = useRef(false);

  useEffect(() => {
    if (!ref.current?.open) ref.current?.showModal();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={`${ids}-title`}
      data-help-exempt="a dialog around one form"
      className={`m-auto max-h-[90dvh] ${wide ? 'w-[min(56rem,calc(100vw-2rem))]' : 'w-[min(36rem,calc(100vw-2rem))]'} overflow-auto rounded-lg border border-border bg-surface p-0 text-start text-base font-normal text-fg`}
      onClose={(e) => {
        // Not a dialog opened inside this one
        if (e.target === e.currentTarget) onClose();
      }}
      onInput={() => {
        typed.current = true;
      }}
      onMouseDown={(e) => {
        // A click beside the dialog closes it, unless something was typed: that would be lost
        if (e.target === e.currentTarget && !typed.current) ref.current?.close();
      }}
      data-testid={`${testId}-dialog`}
    >
      <div className="aun-editor-dialog relative p-5 sm:p-6">
        <div className="aun-editor-dialog-head mb-4 flex items-start justify-between gap-3">
          <h2 id={`${ids}-title`} className="min-w-0 break-words text-xl font-semibold [text-wrap:balance]">{title}</h2>
          <button type="button" onClick={() => ref.current?.close()} aria-label={t('settingsPage.close')} className="-m-2 inline-flex size-10 shrink-0 items-center justify-center rounded text-fg-muted hover:text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-focus" data-testid={`${testId}-close`}>
            <span aria-hidden="true">✕</span>
          </button>
        </div>
        <FloatingListsContext.Provider value={true}>{children}</FloatingListsContext.Provider>
      </div>
    </dialog>
  );
}

interface FormDialogProps {
  /** The button on the page */
  label: ReactNode;
  title: ReactNode;
  testId: string;
  buttonClassName?: string;
  disabled?: boolean;
  wide?: boolean;
  /** Opens with the page, e.g. for a link that fills the form in */
  defaultOpen?: boolean;
  children: (close: () => void) => ReactNode;
}

/** A button and the dialog it opens. */
export function FormDialog({ label, title, testId, buttonClassName = secondaryButtonClass, disabled, wide, defaultOpen = false, children }: FormDialogProps) {
  const [open, setOpen] = useState(defaultOpen);
  const close = () => setOpen(false);
  return (
    <>
      <button type="button" className={buttonClassName} disabled={disabled} aria-haspopup="dialog" onClick={() => setOpen(true)} data-testid={`${testId}-open`}>
        {label}
      </button>
      {open && (
        <EditorDialog title={title} testId={testId} wide={wide} onClose={close}>
          {children(close)}
        </EditorDialog>
      )}
    </>
  );
}
