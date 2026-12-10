/**
 * Small presentational primitives shared by server and client components.
 * They take already-translated strings so they stay i18n-agnostic.
 */
import type { ReportStatus } from '@al-ummah/shared-types';

export function ErrorAlert({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return (
    <div
      role="alert"
      data-testid={testId ?? 'error-alert'}
      className="bg-danger-bg border border-[var(--fanous-color-error-text)] text-danger-fg px-4 py-3 rounded mb-6"
    >
      {children}
    </div>
  );
}

const chipClasses: Record<ReportStatus, string> = {
  pending: 'bg-chip-pending-bg text-chip-pending-fg',
  reviewing: 'bg-chip-reviewing-bg text-chip-reviewing-fg',
  resolved: 'bg-chip-resolved-bg text-chip-resolved-fg',
  dismissed: 'bg-chip-dismissed-bg text-chip-dismissed-fg',
};

export function StatusChip({ status, label, large = false }: { status: ReportStatus; label: string; large?: boolean }) {
  return (
    <span
      data-testid="status-chip"
      data-status={status}
      className={`${large ? 'px-3 py-1' : 'px-2 py-1 text-sm'} rounded font-medium ${chipClasses[status] ?? chipClasses.dismissed}`}
    >
      {label}
    </span>
  );
}

const contactChipClasses: Record<string, string> = {
  new: chipClasses.pending,
  open: chipClasses.reviewing,
  replied: chipClasses.resolved,
  closed: chipClasses.dismissed,
  spam: 'bg-danger-bg text-danger-fg',
  send_failed: 'bg-danger-bg text-danger-fg',
};

/** Contact message status (new, open, replied, closed, spam). */
export function ContactStatusChip({ status, label, large = false }: { status: string; label: string; large?: boolean }) {
  return (
    <span
      data-testid="contact-status-chip"
      data-status={status}
      className={`${large ? 'px-3 py-1' : 'px-2 py-1 text-sm'} rounded font-medium whitespace-nowrap ${contactChipClasses[status] ?? chipClasses.dismissed}`}
    >
      {label}
    </span>
  );
}

export const cardClass = 'bg-surface border border-border rounded-lg p-6';
export const linkClass =
  'text-link hover:text-link-hover underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded';
// Disabled reads as disabled: muted, no hover change, a not-allowed cursor (a Save that can't be pressed must not look pressable)
export const primaryButtonClass =
  'inline-block bg-accent hover:bg-accent-hover text-on-accent font-medium py-3 px-6 rounded transition-colors text-center focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-focus aun-disabled-primary';
export const secondaryButtonClass =
  'inline-block bg-surface-2 hover:bg-surface-hover text-fg border border-border font-medium py-3 px-6 rounded transition-colors text-center focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-focus aun-disabled-secondary';
export const fieldClass =
  'bg-surface-2 text-fg border border-border rounded px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus aun-disabled-field';
/** Added to fieldClass on a field whose value is refused: the danger border, with its message tied by aria-describedby */
export const fieldInvalidClass = 'border-invalid-border ring-1 ring-invalid-border';
