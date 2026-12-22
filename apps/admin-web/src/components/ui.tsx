/**
 * Small presentational primitives shared by server and client components.
 * They take already-translated strings so they stay i18n-agnostic.
 */
import { RefText } from '@/components/RefText';
import type { ReportStatus } from '@al-ummah/shared-types';
import { Tip } from '@/components/help/Tip';
import type { HelpId } from '@/lib/help/ids';

export function ErrorAlert({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return (
    <div
      role="alert"
      data-testid={testId ?? 'error-alert'}
      className="bg-danger-bg border border-[var(--fanous-color-error-text)] text-danger-fg px-4 py-3 rounded mb-6"
    >
      <RefText>{children}</RefText>
    </div>
  );
}

const chipClasses: Record<ReportStatus, string> = {
  pending: 'bg-chip-pending-bg text-chip-pending-fg',
  reviewing: 'bg-chip-reviewing-bg text-chip-reviewing-fg',
  resolved: 'bg-chip-resolved-bg text-chip-resolved-fg',
  dismissed: 'bg-chip-dismissed-bg text-chip-dismissed-fg',
};

/**
 * A report's status in words. With `help` (a help id) it explains itself on hover, focus or tap, with a
 * link to the admin help (owner rule 2026-12-09: every tag has a tooltip).
 */
export function StatusChip({ status, label, large = false, help }: { status: ReportStatus; label: string; large?: boolean; help?: HelpId }) {
  const className = `${large ? 'px-3 py-1' : 'px-2 py-1 text-sm'} rounded font-medium whitespace-nowrap ${chipClasses[status] ?? chipClasses.dismissed}`;
  if (help) {
    return (
      <Tip help={help} className={className} data-testid="status-chip" data-status={status}>
        {label}
      </Tip>
    );
  }
  return (
    <span data-testid="status-chip" data-status={status} className={className}>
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

/** Contact message status (new, open, replied, closed, spam). With `help`, a tooltip says what it means. */
export function ContactStatusChip({ status, label, large = false, help }: { status: string; label: string; large?: boolean; help?: HelpId }) {
  const className = `${large ? 'px-3 py-1' : 'px-2 py-1 text-sm'} rounded font-medium whitespace-nowrap ${contactChipClasses[status] ?? chipClasses.dismissed}`;
  if (help) {
    return (
      <Tip help={help} className={className} data-testid="contact-status-chip" data-status={status}>
        {label}
      </Tip>
    );
  }
  return (
    <span data-testid="contact-status-chip" data-status={status} className={className}>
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
/**
 * Added to fieldClass on a field whose value is refused: the invalid border (lighter in dark mode), with
 * its message tied by aria-describedby. A field with aria-invalid="true" gets the same look from
 * globals.css, focus included.
 */
export const fieldInvalidClass = 'border-invalid-border ring-1 ring-invalid-border';
