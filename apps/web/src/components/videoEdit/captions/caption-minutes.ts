/** What a caption run takes of the caller's minutes, in words, and what it is doing. */
import { fillTemplate, formatNumber, type CaptionMinutesUsage, type CaptionsTranslations } from '@al-ummah/shared-types';
import { SUPPORTED_LANGUAGES } from '@/lib/api/subtitles-types';
import type { CaptionJobView } from '@/lib/api/caption-versions-client';

export interface CaptionTranslationLimits {
  languages: string[];
  maxLanguages: number;
  existing: string[];
}

export interface CaptionMinutes {
  usage: CaptionMinutesUsage;
  minutesNeeded: number | null;
  /** The admin's translation languages (in order), the per-video cap and the languages the video already has; absent from an older API */
  translation?: CaptionTranslationLimits;
}

type CostTexts = { cost: string; costUnlimited: string; costOver: string };

function costText(t: CostTexts, lang: string, usage: CaptionMinutesUsage, minutes: number): string {
  if (usage.unlimited) return fillTemplate(lang, t.costUnlimited, { minutes });
  const remaining = usage.remaining ?? 0;
  return minutes > remaining ? fillTemplate(lang, t.costOver, { minutes, remaining, over: minutes - remaining }) : fillTemplate(lang, t.cost, { minutes, remaining });
}

export const transcribeCostText = (t: CaptionsTranslations, lang: string, usage: CaptionMinutesUsage, minutes: number) => costText(t.jobs, lang, usage, minutes);
export const translateCostText = (t: CaptionsTranslations, lang: string, usage: CaptionMinutesUsage, minutes: number) => costText(t.translate, lang, usage, minutes);

/** The step a run is at ("Transcribing: 3 of 7"); '' once it ended. */
export function jobStepText(t: CaptionsTranslations['jobs'], job: Pick<CaptionJobView, 'status' | 'progress'>, lang = 'en'): string {
  const { progress } = job;
  const counted = (template: string, start: string) =>
    progress && progress.total > 0 ? template.replace('{done}', formatNumber(lang, progress.done)).replace('{total}', formatNumber(lang, progress.total)) : start;
  switch (job.status) {
    case 'transcribing':
      return counted(t.step.transcribing, t.step.transcribingStart);
    case 'translating':
      return counted(t.step.translating, t.step.translatingStart);
    case 'queued':
    case 'waiting_budget':
    case 'extracting':
    case 'postprocessing':
      return t.step[job.status];
    default:
      return '';
  }
}

/**
 * The languages offered (the admin's list and order; every supported language from an older API)
 * and how many more this video may take: the admin's per-video cap less the languages it already
 * has. A language it already has never counts again.
 */
export function translationChoices(minutes: Pick<CaptionMinutes, 'translation'>, sourceLanguage: string) {
  const limits = minutes.translation;
  const offered = limits ? limits.languages : SUPPORTED_LANGUAGES.map((l) => l.code);
  const targets = offered
    .filter((code) => code !== sourceLanguage)
    .map((code) => SUPPORTED_LANGUAGES.find((l) => l.code === code))
    .filter((l): l is (typeof SUPPORTED_LANGUAGES)[number] => !!l);
  const existing = new Set(limits?.existing ?? []);
  const max = limits?.maxLanguages ?? targets.length;
  return { targets, existing, max, room: Math.max(0, max - existing.size) };
}
