'use client';

/**
 * Transcribe on request (AUN-CAPTIONS §3.1): the caption minutes meter, the spoken language (from the
 * video's language) and what the run takes before it starts. It stays there while a run is at work: a
 * new press is a new version, and each run shows as its version in the list. A run that costs more
 * than is left still starts (the balance goes below 0, said plainly before confirming); at a balance
 * of 0 or below a plain line says when the minutes reset, instead of the button (no upsell, no link).
 * Shown only while transcription is on for the channel (GET /api/me/features `captionsTranscribe`).
 */
import React, { useId, useState } from 'react';
import { AlertTriangle, AudioLines, Loader2 } from 'lucide-react';
import { captionMinutesCanStart, dateTimeFormat, fillTemplate, type CaptionsTranslations, type TemplateParams } from '@al-ummah/shared-types';
import { metaSeparator } from '@/lib/i18n/meta-separator';
import { SUPPORTED_LANGUAGES } from '@/lib/api/subtitles-types';
import { transcribeCostText, type CaptionMinutes } from './caption-minutes';
import type { CaptionRuns } from './useCaptionRuns';

export interface CaptionTranscribeProps {
  /** The video's language, when it is one language (the picker's first choice) */
  spokenLanguage?: string;
  minutes: CaptionMinutes;
  runs: Pick<CaptionRuns, 'busy' | 'transcribe'>;
  t: CaptionsTranslations;
  lang: string;
}

export default function CaptionTranscribe({ spokenLanguage, minutes, runs, t: tc, lang }: CaptionTranscribeProps) {
  const t = tc.jobs;
  const fill = (template: string, values: TemplateParams) => fillTemplate(lang, template, values);
  const languageId = useId();
  const [language, setLanguage] = useState(spokenLanguage && SUPPORTED_LANGUAGES.some((l) => l.code === spokenLanguage) ? spokenLanguage : 'ar');
  const { usage, minutesNeeded } = minutes;
  const resets = dateTimeFormat(lang === 'ar' ? 'ar' : 'en', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(usage.resetsAt));
  /** A start needs a balance above 0; a run that costs more starts and goes over */
  const out = !captionMinutesCanStart(usage);
  const over = usage.overdraft;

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

      {out ? (
        <div data-testid="caption-minutes-short" className="space-y-1 rounded-lg border border-border bg-muted p-3 text-sm text-foreground">
          <p>{over > 0 ? fill(t.outOver, { over, date: resets }) : fill(t.outUsed, { date: resets })}</p>
        </div>
      ) : (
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
              onClick={() => void runs.transcribe(language)}
              disabled={!!runs.busy || minutesNeeded === null}
              className="inline-flex h-10 items-center gap-1.5 rounded-md bg-brand px-4 text-sm font-medium text-on-brand hover:bg-brand-hover aun-disabled-primary"
            >
              {runs.busy?.startsWith('transcribe-') && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
              {t.action}
            </button>
          </div>
          <p data-testid="caption-transcribe-cost" className="text-xs text-muted-foreground">
            {minutesNeeded === null ? t.notReady : transcribeCostText(tc, lang, usage, minutesNeeded)}
          </p>
        </div>
      )}
    </div>
  );
}
