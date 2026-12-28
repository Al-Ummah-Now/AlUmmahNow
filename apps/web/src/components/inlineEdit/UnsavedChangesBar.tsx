'use client';

/**
 * Sticky bar at the bottom of a settings page while it has unsaved drafts:
 * "{n} unsaved changes", Discard, Save changes. On phones it floats just above the
 * tab bar (its rounded corners clear of it), with the message on its own line above the buttons. After a save it briefly
 * confirms "Changes saved". Also guards in-app link navigation via the
 * localized confirm dialog (never a browser prompt).
 */

import React from 'react';
import { fillTemplate } from '@al-ummah/shared-types';
import { AlertCircle, Check, Loader2 } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import { useLeaveGuard } from '@/hooks/useLeaveGuard';
import { cn } from '@/lib/utils';

interface UnsavedChangesBarProps {
  /** Number of changed fields; 0 hides the bar (unless `saved` or `error`) */
  count: number;
  onSave: () => void;
  onDiscard: () => void;
  saving?: boolean;
  /** False when a field is invalid; the bar explains why Save is off */
  canSave?: boolean;
  /** Shows "Changes saved" in place of the counter */
  saved?: boolean;
  /** Error from the last save */
  error?: string | null;
  /** Extra content on the saved state, e.g. a "View channel" link */
  savedAction?: React.ReactNode;
  /** data-testid of the Save button */
  saveTestId?: string;
  /**
   * Takes the full width of the column it is in, so its edges line up with the content above it
   * (Studio Profile's editor card). Otherwise it is a centred bar at most max-w-3xl wide.
   */
  fill?: boolean;
}

export function UnsavedChangesBar({
  count,
  onSave,
  onDiscard,
  saving = false,
  canSave = true,
  saved = false,
  error,
  savedAction,
  saveTestId = 'unsaved-changes-save',
  fill = false,
}: UnsavedChangesBarProps) {
  const { t, lang, dir } = useLanguage();
  const leaveDialog = useLeaveGuard(count > 0, t.inlineEdit.leaveWarning);

  const visible = count > 0 || saved || !!error;
  if (!visible) return <>{leaveDialog}</>;

  const message = error
    ? error
    : count === 0
      ? t.inlineEdit.saved
      : !canSave
        ? t.inlineEdit.fixErrors
        : count === 1
          ? t.inlineEdit.unsavedOne
          : fillTemplate(lang === 'ar' ? 'ar' : 'en', t.inlineEdit.unsavedMany, { count });

  return (
    <>
      {leaveDialog}
      <div
        // Phones: 8px above the tab bar or the screen's bottom edge (--tabbar-space, theme/system.css), so the bar's rounded corners show in full
        className={cn(
          'sticky bottom-(--tabbar-space) inset-x-0 z-40 pointer-events-none pt-2 pb-[max(0.5rem,var(--bottom-inset))] lg:pb-[max(0.75rem,var(--bottom-inset))]',
          !fill && 'lg:px-3'
        )}
        dir={dir}
        data-save-bar=""
        data-fill={fill ? 'true' : undefined}
      >
        {/* Page background round the bar (its 8px margins and rounded corners): nothing that scrolls under it shows
            half-cut beside it, between it and the tab bar, or at the window's edge */}
        <span
          className="absolute inset-0 bg-background"
          aria-hidden="true"
          data-testid="unsaved-changes-backdrop"
        />
        <div
          role="region"
          aria-label={t.inlineEdit.saveChanges}
          className={cn(
            'unsaved-bar-enter relative pointer-events-auto flex flex-wrap items-center gap-x-3 gap-y-2',
            fill ? 'w-full' : 'mx-auto max-w-3xl',
            'rounded-2xl border border-border bg-[var(--aun-glass-panel-surface,var(--popover))] backdrop-blur-md text-popover-foreground shadow-[0_12px_40px_-12px_rgba(0,0,0,0.45)] ps-4 pe-2 py-2'
          )}
          data-accent={count > 0 ? 'true' : undefined}
          data-testid="unsaved-changes-bar"
          data-state={error ? 'error' : count === 0 ? 'saved' : canSave ? 'dirty' : 'invalid'}
        >
          {/* Accent: a pill inset from the inline-start edge, clear of the rounded corners */}
          {count > 0 && (
            <span className="absolute start-1.5 inset-y-2.5 w-1 rounded-full bg-[var(--inline-edit-ring)]" aria-hidden="true" data-testid="unsaved-changes-accent" />
          )}
          <p className="flex items-center gap-2 text-sm font-medium min-w-0 basis-full sm:basis-0 sm:flex-1 py-1.5" role="status" aria-live="polite">
            {error ? (
              <AlertCircle className="w-4 h-4 shrink-0 text-[var(--inline-edit-error)]" aria-hidden="true" />
            ) : count === 0 ? (
              <Check className="w-4 h-4 shrink-0 text-[var(--inline-edit-success)]" aria-hidden="true" />
            ) : (
              <span className="w-2 h-2 shrink-0 rounded-full bg-[var(--inline-edit-ring)]" aria-hidden="true" />
            )}
            <span className={cn(error && 'text-[var(--inline-edit-error)]')} data-testid="unsaved-changes-message">
              {message}
            </span>
          </p>
          {count === 0 ? (
            savedAction
          ) : (
            <div className="flex items-center gap-2 basis-full sm:basis-auto sm:ms-auto *:flex-1 sm:*:flex-none">
              <button
                type="button"
                onClick={onDiscard}
                disabled={saving}
                className="b b-ghost inline-flex items-center justify-center min-h-11 px-4"
                data-testid="unsaved-changes-discard"
              >
                {t.inlineEdit.discard}
              </button>
              <button
                type="button"
                onClick={onSave}
                disabled={saving || !canSave}
                className="b b-primary inline-flex items-center justify-center gap-2 min-h-11 px-5 disabled:cursor-not-allowed"
                data-testid={saveTestId}
              >
                {saving && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
                <span>{saving ? t.inlineEdit.saving : t.inlineEdit.saveChanges}</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

export default UnsavedChangesBar;
