'use client';

/**
 * One caption version in Studio: its number, what made it, when, from which version, whether viewers
 * see it, and what can be done with it. A run at work shows its step and Cancel; a failed one its
 * reason and Try again, which is a new version.
 */
import React from 'react';
import { AlertTriangle, BookOpen, Copy, Download, EyeOff, FilePenLine, Languages, Loader2, MoreHorizontal, RotateCw, UploadCloud, X } from 'lucide-react';
import { dateTimeFormat, fillTemplate, joinMeta, type CaptionJobError, type CaptionsTranslations, type CaptionVersion } from '@al-ummah/shared-types';
import { Trash2 } from '@/components/ui/lucide-legacy-icons';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import type { CaptionJobView } from '@/lib/api/caption-versions-client';
import { CAPTION_DOWNLOAD_FORMATS, type CaptionDownloadFormat } from './caption-download';
import { jobStepText } from './caption-minutes';
import { canTranslateFrom, versionLook, type VersionLook } from './version-list';

export interface CaptionVersionRowProps {
  version: CaptionVersion;
  /** The run that makes it, while Studio knows it */
  job?: CaptionJobView;
  t: CaptionsTranslations;
  lang: string;
  label: (code: string) => string;
  /** Something is being changed: its buttons wait */
  busy: boolean;
  /** The one of its own actions that is at work */
  working: string | null;
  translating: boolean;
  onOpen: () => void;
  onPublish: () => void;
  onUnpublish: () => void;
  /** Absent while translation is off, or it can't be translated from */
  onTranslate?: () => void;
  onDownload: (format: CaptionDownloadFormat) => void;
  onCopyId: () => void;
  onDelete: () => void;
  onCancel?: () => void;
  /** Absent when it can't be started again */
  onRetry?: () => void;
  children?: React.ReactNode;
}

const BADGE: Record<VersionLook, string> = {
  published: 'border border-current text-[var(--fanous-color-success-text)]',
  outdated: 'bg-brand-soft text-brand-ink',
  unpublished: 'border border-current bg-muted text-foreground',
  in_progress: 'bg-brand-soft text-brand-ink',
  failed: 'border border-current text-[var(--fanous-color-error-text)]',
};
const button = 'inline-flex h-10 items-center justify-center gap-1.5 rounded-md px-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';
const secondary = `${button} border border-border bg-background text-foreground hover:bg-muted aun-disabled-secondary`;
const spinner = <Loader2 className="h-4 w-4 animate-spin" aria-hidden />;

export default function CaptionVersionRow(props: CaptionVersionRowProps) {
  const { version: v, job, t, lang, label, busy, working, translating } = props;
  const tv = t.versions;
  const look = versionLook(v);
  const name = fillTemplate(lang, tv.name, { number: v.number });
  const named = (action: string) => fillTemplate(lang, tv.named, { action, name });
  const when = dateTimeFormat(lang === 'ar' ? 'ar' : 'en', { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(v.createdAt));
  const facts = [tv.kind[v.kind], when, ...(v.state === 'ready' ? [fillTemplate(lang, tv.lines, { count: v.cues })] : []), ...(v.edited ? [tv.edited] : []), ...(v.createdBy ? [fillTemplate(lang, tv.by, { name: v.createdBy.name })] : [])];
  const step = v.state === 'in_progress' ? (job && jobStepText(t.jobs, job, lang)) || tv.preparing : '';
  const reason = v.error === 'transcript_gone' ? t.claim.failed.transcript_gone : v.kind === 'review' ? t.claim.failed.failed : t.jobs.failed[(v.error ?? 'failed') as CaptionJobError] ?? t.jobs.failed.failed;
  const refunded = v.state === 'failed' && job && job.minutesReserved > 0 && !job.waived ? fillTemplate(lang, t.jobs.refunded, { minutes: job.minutesReserved }) : null;

  return (
    <li data-testid="caption-version" data-version-id={v.id} data-number={v.number} data-state={look} className="relative p-4">
      <div className="flex flex-col gap-3 md:flex-row md:items-start">
        <div className="min-w-0 flex-1 space-y-1">
          {/* On a phone "More" sits in the corner beside these two lines, not on a line of its own under the actions */}
          <div className="flex flex-wrap items-center gap-2 pe-12 md:pe-0">
            <h5 className="text-sm font-semibold text-foreground">{name}</h5>
            <span data-testid="caption-version-state" role={look === 'in_progress' ? 'status' : undefined} className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ${BADGE[look]}`}>
              {look === 'in_progress' && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
              {step || tv.state[look]}
            </span>
          </div>
          <p className="pe-12 text-xs text-muted-foreground md:pe-0">{joinMeta(lang, facts, '·').replaceAll(' ·', '\u00a0·')}</p>
          {v.sourceLanguage && v.sourceNumber !== undefined && (
            <p data-testid="caption-version-source" className="text-xs text-muted-foreground">
              {fillTemplate(lang, tv.from, { number: v.sourceNumber, language: label(v.sourceLanguage) })}
            </p>
          )}
          {v.state === 'failed' && (
            <div className="space-y-1">
              <p data-testid="caption-version-reason" className="text-sm text-[var(--fanous-color-error-text)]">{reason}</p>
              {refunded && <p className="text-xs text-muted-foreground">{refunded}</p>}
            </div>
          )}
          {v.state === 'ready' && v.kind === 'translate' && !v.published && (
            // A warning callout in every theme, by its icon, start bar and tint as well as its colour (Zujaj's ink is close
            // to its body text). Full width at every size: a wrapped box can't shrink to its lines, so it never hugs on
            // one screen and stretches on another
            <p data-testid="caption-version-machine" className="flex w-full items-start gap-1.5 rounded-md border-s-2 border-brand-ink bg-brand-soft px-2 py-1.5 text-xs font-semibold text-brand-ink">
              <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
              <span style={{ textWrap: 'balance' }}>{t.translate.review}</span>
            </p>
          )}
          {v.linesNeedingReview > 0 && (
            <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
              {v.linesNeedingReview === 1 ? t.translate.oneLineNeedsReview : fillTemplate(lang, t.translate.linesNeedReview, { count: v.linesNeedingReview })}
            </p>
          )}
          {v.pendingQuran > 0 && (
            <p className="flex items-center gap-1.5 text-xs font-medium text-brand-ink">
              <BookOpen className="h-3.5 w-3.5" aria-hidden />
              {fillTemplate(lang, t.quranPending, { count: v.pendingQuran })}
            </p>
          )}
        </div>

        <div className="flex flex-wrap gap-2">
          {v.state === 'ready' && (
            <>
              <button type="button" data-testid="caption-version-open" aria-label={named(tv.open)} onClick={props.onOpen} className={secondary}>
                <FilePenLine className="h-4 w-4" aria-hidden />
                {tv.open}
              </button>
              {look === 'published' ? (
                <button type="button" data-testid="caption-version-unpublish" aria-label={named(tv.unpublish)} onClick={props.onUnpublish} disabled={busy} className={secondary}>
                  {working === 'unpublish' ? spinner : <EyeOff className="h-4 w-4" aria-hidden />}
                  {tv.unpublish}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="caption-version-publish"
                  aria-label={named(look === 'outdated' ? tv.publishChanges : tv.publish)}
                  onClick={props.onPublish}
                  disabled={busy || v.cues === 0}
                  className={`${button} bg-primary font-medium text-primary-foreground aun-disabled-primary`}
                >
                  {working === 'publish' ? spinner : <UploadCloud className="h-4 w-4" aria-hidden />}
                  {look === 'outdated' ? tv.publishChanges : tv.publish}
                </button>
              )}
              {props.onTranslate && canTranslateFrom(v) && (
                <button type="button" data-testid="caption-version-translate" aria-label={named(tv.translate)} title={tv.translate} aria-expanded={translating} onClick={props.onTranslate} className={secondary}>
                  <Languages className="h-4 w-4" aria-hidden />
                  {t.translate.action}
                </button>
              )}
            </>
          )}
          {v.state === 'in_progress' && props.onCancel && (
            <button type="button" data-testid="caption-version-cancel" aria-label={named(t.jobs.cancel)} onClick={props.onCancel} disabled={busy || job?.status === 'postprocessing'} className={secondary}>
              {working === 'cancel' ? spinner : <X className="h-4 w-4" aria-hidden />}
              {t.jobs.cancel}
            </button>
          )}
          {v.state === 'failed' && props.onRetry && (
            <button type="button" data-testid="caption-version-retry" aria-label={named(t.jobs.tryAgain)} onClick={props.onRetry} disabled={busy} className={secondary}>
              <RotateCw className="h-4 w-4" aria-hidden />
              {t.jobs.tryAgain}
            </button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" data-testid="caption-version-more" aria-label={named(tv.more)} title={tv.more} className={`${secondary} absolute end-4 top-4 w-10 !px-0 md:static`}>
                {working === 'delete' || working === 'download' || (look === 'outdated' && working === 'unpublish') ? spinner : <MoreHorizontal className="h-4 w-4" aria-hidden />}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-w-[calc(100vw-2rem)]">
              {look === 'outdated' && (
                <DropdownMenuItem data-testid="caption-version-unpublish" className="min-h-10" disabled={busy} onSelect={props.onUnpublish}>
                  <EyeOff aria-hidden />
                  {tv.unpublish}
                </DropdownMenuItem>
              )}
              {v.state === 'ready' &&
                CAPTION_DOWNLOAD_FORMATS.map((format) => (
                  <DropdownMenuItem key={format} data-testid={`caption-version-download-${format}`} className="min-h-10" disabled={busy || v.cues === 0} onSelect={() => props.onDownload(format)}>
                    <Download aria-hidden />
                    {/* A file format reads left to right in Arabic too: no flipped brackets */}
                    <span>{fillTemplate(lang, tv.download, { format: `\u2066${t.download[format]}\u2069` })}</span>
                  </DropdownMenuItem>
                ))}
              <DropdownMenuItem data-testid="caption-version-copy-id" className="min-h-10" onSelect={props.onCopyId}>
                <Copy aria-hidden />
                {tv.copyId}
              </DropdownMenuItem>
              {v.state !== 'in_progress' && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem data-testid="caption-version-delete" className="min-h-10" variant="destructive" disabled={busy || v.published} onSelect={props.onDelete}>
                    <Trash2 aria-hidden />
                    <span className="flex flex-col">
                      {tv.delete}
                      {v.published && <span className="text-xs">{tv.deletePublished}</span>}
                    </span>
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {props.children}
    </li>
  );
}
