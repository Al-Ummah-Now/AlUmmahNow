'use client';

/**
 * The value inside an admin table cell (owner 2026-12-20). Every table uses these, so every column
 * behaves the same:
 *
 * - one line, a compact form (lib/list/cells.ts), cut with an ellipsis when the column is narrow;
 * - the full value in the shared tooltip (useControlTip) on hover, and when the cell's copy button
 *   has keyboard focus; the button's name is "Copy <full value>", so a screen reader hears it all;
 * - a copy button that copies the full value (never the short one) and says "Copied" in the shared
 *   toast. It shows on row hover and focus, and always on a touch screen (globals.css .aun-copy).
 *
 * CellValue: text, ids, URLs, emails, paths. CellTime: a date ("Dec 20", the year only when it is
 * not this year) with the full local time, its zone and UTC in the tooltip. CellCopy: a cell whose
 * content is already rich (a link, a badge) gets the copy button and tooltip for its value.
 */
import { useLayoutEffect, useRef, useState } from 'react';
import { useControlTip } from '@/components/help/Tip';
import { useTimeZone } from '@/components/LocalTime';
import { numberFormat } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatDate, formatShortDate, formatUtc } from '@/i18n/translate';
import { shortOf, valueDirection, type CellKind } from '@/lib/list/cells';
import { copyText, showCopiedToast } from '@/lib/list/copy';
import { logger } from '@/lib/logger-client';

const WHOLE = { whole: true } as const;

function CopyIcon() {
  return (
    <svg aria-hidden="true" data-help-exempt="the icon of the labelled Copy button" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 3.5v-.5a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5" />
    </svg>
  );
}

/** The copy button of a cell: copies `value`, says "Copied" in the shared toast. */
export function CopyButton({ value, testId }: { value: string; testId?: string }) {
  const { t } = useLanguage();
  return (
    <button
      type="button"
      className="aun-copy"
      aria-label={t('list.cell.copyValue', { value })}
      data-testid={testId ?? 'cell-copy'}
      data-copy-value={value}
      onClick={async (e) => {
        e.stopPropagation();
        e.preventDefault();
        const ok = await copyText(value);
        if (!ok) logger.debug('[cell] Copy refused by the browser', { length: value.length });
        showCopiedToast(ok ? t('list.cell.copied') : t('list.cell.copyFailed'), ok ? 'ok' : 'error');
      }}
    >
      <CopyIcon />
    </button>
  );
}

/** True while the element's text is larger than its box (cut by the ellipsis). */
function useCut(dep: unknown) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setCut(el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [dep]);
  return { ref, cut };
}

interface CellShellProps {
  /** The full value: the tooltip, the copy and the accessible name. */
  full: string;
  /** Lines under the full value in the tooltip (a time's UTC). */
  detail?: readonly string[];
  /** Always show the tooltip (the shown text is shorter than the full value); otherwise only when cut. */
  shortened: boolean;
  copy: boolean;
  testId?: string;
  copyTestId?: string;
  className?: string;
  textClassName?: string;
  dir?: 'ltr' | 'rtl';
  children: React.ReactNode;
}

function CellShell({ full, detail, shortened, copy, testId, copyTestId, className, textClassName, dir, children }: CellShellProps) {
  const { ref, cut } = useCut(full);
  const tip = useControlTip(full, shortened || cut || !!detail?.length, detail);
  const tipProps = tip.props as Partial<{
    ref: (el: HTMLElement | null) => void;
    onFocus: (e: React.FocusEvent<HTMLElement>) => void;
    onMouseEnter: React.MouseEventHandler<HTMLElement>;
    onMouseLeave: React.MouseEventHandler<HTMLElement>;
    onBlur: React.FocusEventHandler<HTMLElement>;
    onKeyDown: React.KeyboardEventHandler<HTMLElement>;
  }>;
  return (
    <>
      <span
        ref={tipProps.ref}
        className={`aun-cell ${className ?? ''}`}
        data-testid={testId}
        data-full={full}
        onMouseEnter={tipProps.onMouseEnter}
        onMouseLeave={tipProps.onMouseLeave}
        onBlur={tipProps.onBlur}
        onKeyDown={tipProps.onKeyDown}
        // The copy button is the cell's keyboard stop: its keyboard focus opens the tooltip
        onFocus={(e) => {
          if (e.target instanceof HTMLElement && e.target.classList.contains('aun-copy')) tipProps.onFocus?.({ ...e, currentTarget: e.target } as React.FocusEvent<HTMLElement>);
        }}
      >
        <span ref={ref} className={`aun-cell-text ${textClassName ?? ''}`} dir={dir}>
          {children}
        </span>
        {copy && full !== '' && <CopyButton value={full} testId={copyTestId} />}
      </span>
      {tip.bubble}
    </>
  );
}

export interface CellValueProps {
  /** The full value. */
  value: string | number | null | undefined;
  /** How to shorten it (default text: whole, cut by the ellipsis when narrow). */
  kind?: CellKind;
  /** A short form chosen by the caller (a compound value's words without its model id). */
  short?: string;
  /** Rich content shown instead of the text (a link around the short form); `value` is still what is copied. */
  children?: React.ReactNode;
  /** Monospace and left to right (ids, keys, model names). */
  mono?: boolean;
  /** Shown when there is no value ("—"); not copied. */
  empty?: React.ReactNode;
  copy?: boolean;
  testId?: string;
  copyTestId?: string;
  className?: string;
}

export function CellValue({ value, kind = 'text', short, children, mono = false, empty = '—', copy = true, testId, copyTestId, className }: CellValueProps) {
  const { locale } = useLanguage();
  // A count in the locale's digits (Arabic: ٠–٩, never grouped)
  const full = value === null || value === undefined ? '' : typeof value === 'number' ? (Number.isFinite(value) ? numberFormat(locale).format(value) : '') : String(value);
  if (full === '') return <span className="text-fg-muted" data-testid={testId}>{empty}</span>;
  const shown = short ?? shortOf(kind, full);
  const technical = mono || kind === 'id' || kind === 'url' || kind === 'path' || kind === 'email';
  return (
    <CellShell
      full={full}
      shortened={shown !== full}
      copy={copy}
      testId={testId}
      copyTestId={copyTestId}
      className={className}
      textClassName={mono || kind === 'id' || kind === 'path' ? 'font-mono' : ''}
      dir={technical ? 'ltr' : valueDirection(full)}
    >
      {children ?? shown}
    </CellShell>
  );
}

/** A cell whose content is already built (a link, a status badge): adds the tooltip and copy of `value`. */
export function CellCopy({ value, children, copy = true, testId, copyTestId, className }: { value: string; children: React.ReactNode; copy?: boolean; testId?: string; copyTestId?: string; className?: string }) {
  return (
    <CellShell full={value} shortened={false} copy={copy} testId={testId} copyTestId={copyTestId} className={className}>
      {children}
    </CellShell>
  );
}

/**
 * A date in a table cell: "Dec 20" ("Dec 20, 2025" another year) in the viewer's zone, the full
 * local time with its zone and the UTC time in the tooltip, the full local time copied.
 * `template` puts it in a phrase ("Created {when}"); with `short` the cell shows the date alone and
 * the phrase is only in the tooltip and the copy (the column's header already says it).
 */
export function CellTime({ value, template, short: dateOnly = false, copy = true, testId, copyTestId, className }: { value: string | number | Date | null | undefined; template?: string; short?: boolean; copy?: boolean; testId?: string; copyTestId?: string; className?: string }) {
  const { locale } = useLanguage();
  const zone = useTimeZone();
  if (value === null || value === undefined || value === '') return <span className="text-fg-muted" data-testid={testId}>—</span>;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return <CellValue value={String(value)} testId={testId} copy={copy} />;
  const iso = typeof value === 'string' ? value : date.toISOString();
  const short = formatShortDate(value, locale, zone);
  const fullTime = formatDate(value, locale, true, zone, WHOLE);
  const utc = formatUtc(value, locale, WHOLE);
  const fill = (when: string) => (template ? template.replace('{when}', when) : when);
  return (
    <CellShell full={fill(fullTime)} detail={utc ? [utc] : undefined} shortened copy={copy} testId={testId} copyTestId={copyTestId} className={className}>
      <time dateTime={iso}>{dateOnly ? short : fill(short)}</time>
    </CellShell>
  );
}
