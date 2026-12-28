'use client';

/**
 * Translate a caption version (AUN-CAPTIONS §3.3), opened from its row: the target languages and the
 * caption-minutes cost before confirming (one video length per language). Each language becomes a new
 * version, whatever it has already. Quran is never machine-translated: confirmed ayat show in the
 * channel's chosen Quran Foundation translation. Never automatic: the creator asks for it, and checks
 * each translation before publishing.
 */
import React, { useId, useState } from 'react';
import { BookOpen, Languages, Loader2 } from 'lucide-react';
import { captionMinutesCanStart, fillTemplate, type CaptionsTranslations, type CaptionVersion } from '@al-ummah/shared-types';
import { translateCostText, translationChoices, type CaptionMinutes } from './caption-minutes';
import type { CaptionRuns } from './useCaptionRuns';

export interface CaptionTranslateProps {
  source: Pick<CaptionVersion, 'id' | 'number' | 'language'>;
  minutes: CaptionMinutes;
  runs: Pick<CaptionRuns, 'busy' | 'translate'>;
  t: CaptionsTranslations;
  lang: string;
  label: (code: string) => string;
  onClose: () => void;
}

export default function CaptionTranslate({ source, minutes, runs, t, lang, label, onClose }: CaptionTranslateProps) {
  const ids = useId();
  const tt = t.translate;
  const [chosen, setChosen] = useState<string[]>([]);
  const { usage, minutesNeeded } = minutes;
  const { targets, existing: already, max, room } = translationChoices(minutes, source.language);
  const full = (list: string[], code: string) => !already.has(code) && list.filter((c) => !already.has(c)).length >= room;
  const canStart = captionMinutesCanStart(usage);
  const busy = !!runs.busy;

  const toggle = (code: string, on: boolean) => setChosen((list) => (on ? (full(list, code) ? list : [...list, code]) : list.filter((c) => c !== code)));

  const start = async () => {
    if (await runs.translate({ language: source.language, versionId: source.id }, chosen)) onClose();
  };

  return (
    <div data-testid="caption-translate" className="mt-3 space-y-3 rounded-lg border border-border bg-muted/40 p-3">
      <div className="flex items-start gap-2">
        <Languages className="mt-0.5 h-5 w-5 shrink-0 text-brand-ink" aria-hidden />
        <div className="space-y-1">
          <p className="text-sm font-semibold text-foreground">{fillTemplate(lang, tt.title, { number: source.number })}</p>
          <p className="max-w-prose text-xs text-muted-foreground">{fillTemplate(lang, tt.body, { language: label(source.language) })}</p>
        </div>
      </div>
      <p className="inline-flex items-start gap-1.5 text-xs text-muted-foreground">
        <BookOpen className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        {tt.quranNote}
      </p>
      <fieldset disabled={busy}>
        <legend className="text-xs font-medium text-foreground">{tt.languagesLabel}</legend>
        <p id={`${ids}-limit`} className="text-xs text-muted-foreground">
          {fillTemplate(lang, tt.limit, { count: max })}
        </p>
        <div className="mt-2 flex flex-wrap gap-2" aria-describedby={`${ids}-limit`}>
          {targets.map((l) => {
            const on = chosen.includes(l.code);
            return (
              <label
                key={l.code}
                className={`inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-full border px-3 text-sm ${on ? 'border-brand bg-brand-soft text-brand-ink' : 'border-border bg-background text-foreground'} has-[:disabled]:cursor-not-allowed has-[:disabled]:border-[var(--fanous-c-divider-line)] has-[:disabled]:bg-[var(--fanous-c-button-secondary-disabled-bg)] has-[:disabled]:text-[var(--fanous-c-button-secondary-disabled-text)] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring`}
              >
                <input type="checkbox" className="sr-only" checked={on} disabled={!on && full(chosen, l.code)} onChange={(e) => toggle(l.code, e.target.checked)} data-testid={`caption-translate-lang-${l.code}`} />
                <span className="own-dir" lang={l.code} dir="auto">
                  {lang === 'ar' ? l.nameAr : l.name}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      <p data-testid="caption-translate-cost" className="text-xs text-muted-foreground">
        {minutesNeeded === null ? tt.notReady : chosen.length ? translateCostText(t, lang, usage, minutesNeeded * chosen.length) : null}
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          data-testid="caption-translate-action"
          onClick={() => void start()}
          disabled={busy || !chosen.length || minutesNeeded === null || !canStart}
          className="inline-flex h-10 items-center gap-1.5 rounded-md bg-brand px-4 text-sm font-medium text-on-brand hover:bg-brand-hover aun-disabled-primary"
        >
          {runs.busy?.startsWith('translate-') && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          {tt.confirm}
        </button>
        <button type="button" onClick={onClose} className="inline-flex h-10 items-center rounded-md border border-border bg-background px-3 text-sm text-foreground hover:bg-muted">
          {tt.cancel}
        </button>
      </div>
      {!canStart && <p className="text-xs text-[var(--fanous-color-error-text)]">{tt.noMinutes}</p>}
    </div>
  );
}
