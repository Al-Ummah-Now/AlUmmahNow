'use client';

/**
 * Transcribe on request (AUN-CAPTIONS §3.1): the caption minutes meter, the spoken language
 * (from the video's language), the cost line before confirming, each language's running job with
 * its step and Cancel, and why a job failed with the minutes given back. A job that costs more
 * than is left still starts (the balance goes below 0, said plainly before confirming); at a
 * balance of 0 or below a plain line says when the minutes reset, instead of the button (no
 * upsell, no link). Shown only while transcription is on for the channel (GET /api/me/features
 * `captionsTranscribe`: configured, and the plan has caption minutes). CaptionDraftsPanel loads
 * the jobs and minutes and polls while a job runs.
 */
import React, { useId, useState } from 'react';
import { AlertTriangle, AudioLines, Loader2, X } from 'lucide-react';
import { captionMinutesCanStart, FEATURE_OFF_CODE, isCaptionJobActive, type CaptionMinutesUsage, type CaptionsTranslations, dateTimeFormat, formatNumber, fillTemplate, type TemplateParams } from '@al-ummah/shared-types';
import { reportError } from '@/lib/errors/reporter';
import { SUPPORTED_LANGUAGES } from '@/lib/api/subtitles-types';
import { cancelCaptionJob, startCaptionJob, type CaptionJobView } from '@/lib/api/caption-drafts-client';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog';

import { metaSeparator } from '@/lib/i18n/meta-separator';
export interface CaptionMinutes {
  usage: CaptionMinutesUsage;
  minutesNeeded: number | null;
  /** The admin's translation languages (in order), the per-video cap and the languages the video already has; absent from an older API */
  translation?: CaptionTranslationLimits;
}

export interface CaptionTranslationLimits {
  languages: string[];
  maxLanguages: number;
  existing: string[];
}

export interface CaptionTranscribeProps {
  videoId: string;
  /** The video's language, when it is one language (the picker's first choice) */
  spokenLanguage?: string;
  jobs: CaptionJobView[];
  minutes: CaptionMinutes;
  draftLanguages: string[];
  t: CaptionsTranslations['jobs'];
  lang: string;
  cancelLabel: string;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  label: (code: string) => string;
  /** Something changed: jobs, minutes and drafts reload */
  reload: () => Promise<void>;
  /** The server answered 404 feature_off (switched off meanwhile): the features are read again */
  onFeatureOff?: () => void;
}

/** The newest job of each language, when it is running or failed (a ready job is its draft; a cancelled one is gone). */
export function visibleJobs(jobs: CaptionJobView[]): CaptionJobView[] {
  const seen = new Set<string>();
  const out: CaptionJobView[] = [];
  for (const job of jobs) {
    if (seen.has(job.language)) continue;
    seen.add(job.language);
    if (isCaptionJobActive(job.status) || job.status === 'failed') out.push(job);
  }
  return out;
}

export function jobStepText(t: CaptionsTranslations['jobs'], job: CaptionJobView, lang = 'en'): string {
  switch (job.status) {
    case 'transcribing':
      return job.progress && job.progress.total > 0 ? t.step.transcribing.replace('{done}', formatNumber(lang, job.progress.done)).replace('{total}', formatNumber(lang, job.progress.total)) : t.step.transcribingStart;
    case 'translating':
      return job.progress && job.progress.total > 0 ? t.step.translating.replace('{done}', formatNumber(lang, job.progress.done)).replace('{total}', formatNumber(lang, job.progress.total)) : t.step.translatingStart;
    case 'queued':
    case 'waiting_budget':
    case 'extracting':
    case 'postprocessing':
      return t.step[job.status];
    default:
      return '';
  }
}

/** Fills {name} placeholders; numbers in the page's digits (locale-format). */
const fillIn = (lang: string, template: string, values: TemplateParams) => fillTemplate(lang === 'ar' ? 'ar' : 'en', template, values);

export default function CaptionTranscribe({ videoId, spokenLanguage, jobs, minutes, draftLanguages, t, lang, cancelLabel, confirm, label, reload, onFeatureOff }: CaptionTranscribeProps) {
  const fill = (template: string, values: TemplateParams) => fillIn(lang, template, values);
  const languageId = useId();
  const [language, setLanguage] = useState(spokenLanguage && SUPPORTED_LANGUAGES.some((l) => l.code === spokenLanguage) ? spokenLanguage : 'ar');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** Set by a 402: the server's view of the minutes wins over the loaded one */
  const [refusal, setRefusal] = useState<CaptionMinutes | null>(null);

  const { usage, minutesNeeded } = refusal ?? minutes;
  const resets = dateTimeFormat(lang === 'ar' ? 'ar' : 'en', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(usage.resetsAt));
  // Translations show with their source draft (CaptionTranslate); a running one doesn't block this form
  const shown = visibleJobs(jobs.filter((j) => j.kind !== 'translate'));
  /** One job at a time: while one runs, its chip replaces the form */
  const running = shown.some((j) => isCaptionJobActive(j.status));
  const retry = shown.some((j) => j.language === language && j.status === 'failed');
  /** A start needs a balance above 0; a job that costs more starts and goes over */
  const out = !captionMinutesCanStart(usage);
  const over = usage.overdraft;
  const costText = (needed: number) => {
    if (usage.unlimited) return fill(t.costUnlimited, { minutes: needed });
    const remaining = usage.remaining ?? 0;
    return needed > remaining ? fill(t.costOver, { minutes: needed, remaining, over: needed - remaining }) : fill(t.cost, { minutes: needed, remaining });
  };

  const report = (what: string, status: number, error: string) => {
    if (status >= 500 || status === 0) reportError(new Error(`caption job ${what} failed: ${error}`), { shown: true, status, extra: { videoId, language } });
  };

  const start = async (code: string, replace = false) => {
    setNotice(null);
    if (minutesNeeded === null) return;
    if (!replace && draftLanguages.includes(code)) {
      const yes = await confirm({ title: t.replaceTitle, description: `${fill(t.replaceBody, { language: label(code) })} ${costText(minutesNeeded)}`, confirmLabel: t.action, cancelLabel, danger: true });
      if (!yes) return;
      replace = true;
    } else {
      const yes = await confirm({ title: t.confirmTitle, description: costText(minutesNeeded), confirmLabel: t.action, cancelLabel, danger: false });
      if (!yes) return;
    }
    setBusy(`start-${code}`);
    const res = await startCaptionJob(videoId, code, replace);
    setBusy(null);
    if (!res.ok) {
      if (res.status === 404 && res.error === FEATURE_OFF_CODE) {
        onFeatureOff?.();
      } else if (res.status === 402 && res.details?.usage) {
        setRefusal({ usage: res.details.usage as CaptionMinutesUsage, minutesNeeded: typeof res.details.minutesNeeded === 'number' ? res.details.minutesNeeded : minutesNeeded });
      } else if (res.error === 'draft_exists' && !replace) {
        // A draft appeared since the list loaded
        const yes = await confirm({ title: t.replaceTitle, description: `${fill(t.replaceBody, { language: label(code) })} ${costText(minutesNeeded)}`, confirmLabel: t.action, cancelLabel, danger: true });
        if (yes) await start(code, true);
        else await reload();
      } else {
        setNotice(res.error === 'video_not_ready' ? t.notReady : res.status === 503 ? t.paused : t.requestFailed);
        report('start', res.status, res.error);
      }
      return;
    }
    setRefusal(null);
    await reload();
  };

  const cancel = async (job: CaptionJobView) => {
    const yes = await confirm({ title: t.cancelTitle, description: t.cancelBody, confirmLabel: t.cancelConfirm, cancelLabel: t.keep, danger: true });
    if (!yes) return;
    setNotice(null);
    setBusy(`cancel-${job.id}`);
    const res = await cancelCaptionJob(videoId, job.id);
    setBusy(null);
    if (!res.ok) {
      setNotice(res.error === 'job_finishing' ? t.finishing : t.cancelFailed);
      report('cancel', res.status, res.error);
    } else {
      setNotice(t.cancelled);
    }
    await reload();
  };

  return (
    <div data-testid="caption-transcribe" className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-sm">
      <div className="flex items-start gap-3">
        <AudioLines className="mt-0.5 h-5 w-5 shrink-0 text-brand-ink" aria-hidden />
        <div className="space-y-1">
          <h4 className="text-base font-semibold text-foreground">{t.title}</h4>
          <p className="max-w-prose text-xs text-muted-foreground">{t.body}</p>
        </div>
      </div>

      <div data-testid="caption-minutes" className="space-y-1">
        <p className={`text-xs font-medium ${over > 0 ? 'text-[var(--fanous-color-error-text)]' : 'text-foreground'}`}>
          {usage.unlimited
            ? t.meterUnlimited
            : over > 0
              ? fill(t.meterOver, { used: usage.monthUsed + over, limit: usage.monthLimit ?? 0, over })
              : fill(t.meter, { used: usage.monthUsed, limit: usage.monthLimit ?? 0, date: resets })}
          {!usage.unlimited && usage.packsRemaining > 0 && <span className="text-muted-foreground">{metaSeparator(lang, '·')}{fill(t.meterPacks, { count: usage.packsRemaining })}</span>}
        </p>
        {!usage.unlimited && usage.monthLimit ? (
          <div
            role="meter"
            aria-label={t.meterLabel}
            aria-valuemin={0}
            aria-valuemax={usage.monthLimit}
            aria-valuenow={Math.min(usage.monthUsed + over, usage.monthLimit)}
            aria-valuetext={over > 0 ? fill(t.meterOver, { used: usage.monthUsed + over, limit: usage.monthLimit, over }) : undefined}
            className="h-2 max-w-md overflow-hidden rounded-full bg-muted-foreground/25"
          >
            <div
              className={`h-full rounded-full ${out || over > 0 ? 'bg-[var(--fanous-color-error-fill)]' : usage.warning ? 'bg-brand-ink' : 'bg-brand'}`}
              style={{ width: `${Math.min(100, (usage.monthUsed / usage.monthLimit) * 100)}%` }}
            />
          </div>
        ) : null}
        {usage.held > 0 && !usage.unlimited && (
          <p data-testid="caption-minutes-held" className="text-xs text-muted-foreground">
            {fill(t.meterHeld, { count: usage.held })}
          </p>
        )}
        {usage.warning && !usage.unlimited && !out && (
          <p data-testid="caption-minutes-warning" className="inline-flex items-center gap-1 text-xs font-medium text-brand-ink">
            <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
            {t.meterWarning}
          </p>
        )}
      </div>

      {notice && (
        <p role="status" className="text-sm text-foreground">
          {notice}
        </p>
      )}

      {shown.length > 0 && (
        <ul className="space-y-2">
          {shown.map((job) =>
            job.status === 'failed' ? (
              <li key={job.id} role="alert" data-testid="caption-job-failed" data-language={job.language} className="space-y-1 text-sm">
                <p className="text-[var(--fanous-color-error-text)]">
                  {label(job.language)}: {t.failed[job.error ?? 'failed']}
                </p>
                {job.minutesReserved > 0 && !job.waived && <p className="text-xs text-muted-foreground">{fill(t.refunded, { minutes: job.minutesReserved })}</p>}
              </li>
            ) : (
              <li key={job.id} data-testid="caption-job" data-language={job.language} data-status={job.status} className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span role="status" className="inline-flex items-center gap-1.5 rounded-full bg-brand-soft px-2.5 py-1 text-xs font-medium text-brand-ink">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                    {fill(t.chip, { language: label(job.language), step: jobStepText(t, job, lang) })}
                  </span>
                  <button
                    type="button"
                    data-testid="caption-job-cancel"
                    onClick={() => void cancel(job)}
                    disabled={!!busy || job.status === 'postprocessing'}
                    className="inline-flex h-9 items-center gap-1 rounded-md border border-border bg-background px-3 text-sm text-foreground hover:bg-muted aun-disabled-secondary"
                  >
                    {busy === `cancel-${job.id}` ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <X className="h-4 w-4" aria-hidden />}
                    {t.cancel}
                  </button>
                </div>
                {job.status === 'waiting_budget' && <p className="text-xs text-muted-foreground">{t.waitingBudgetHint}</p>}
              </li>
            ),
          )}
        </ul>
      )}

      {out ? (
        <div data-testid="caption-minutes-short" className="space-y-1 rounded-lg border border-border bg-muted p-3 text-sm text-foreground">
          <p>{over > 0 ? fill(t.outOver, { over, date: resets }) : fill(t.outUsed, { date: resets })}</p>
        </div>
      ) : running ? null : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1">
              <label htmlFor={languageId} className="text-xs font-medium text-foreground">
                {t.languageLabel}
              </label>
              <select id={languageId} value={language} onChange={(e) => setLanguage(e.target.value)} className="h-10 rounded-md border border-border bg-background px-2 text-sm text-foreground">
                {SUPPORTED_LANGUAGES.map((l) => (
                  <option key={l.code} value={l.code}>
                    {lang === 'ar' ? l.nameAr : l.name}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              data-testid="caption-transcribe-action"
              onClick={() => void start(language)}
              disabled={!!busy || minutesNeeded === null}
              className="inline-flex h-10 items-center gap-1.5 rounded-md bg-brand px-4 text-sm font-medium text-on-brand hover:bg-brand-hover aun-disabled-primary"
            >
              {busy?.startsWith('start-') && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
              {retry ? t.tryAgain : t.action}
            </button>
          </div>
          <p data-testid="caption-transcribe-cost" className="text-xs text-muted-foreground">
            {minutesNeeded === null ? t.notReady : costText(minutesNeeded)}
          </p>
        </div>
      )}
    </div>
  );
}
