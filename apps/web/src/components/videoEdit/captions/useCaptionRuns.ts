'use client';

/**
 * Starting and canceling caption runs from Studio: transcribe, translate, and use the video review's
 * transcript. Each press asks with its cost, and is a new version of its own, also while another runs.
 * A press carries one `requestId`; when nobody knows whether it arrived (the network failed), the next
 * press for the same thing sends the same one, so it never runs or charges twice.
 */
import { useCallback, useRef, useState } from 'react';
import { FEATURE_OFF_CODE, fillTemplate, type CaptionMinutesUsage, type CaptionsTranslations } from '@al-ummah/shared-types';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog';
import { reportError } from '@/lib/errors/reporter';
import { cancelCaptionJob, claimReviewTranscript, startCaptionJob, startCaptionTranslation, type ActionResult, type CaptionJobView } from '@/lib/api/caption-versions-client';
import { transcribeCostText, translateCostText, type CaptionMinutes } from './caption-minutes';

export interface CaptionRunsOptions {
  videoId: string;
  lang: string;
  t: CaptionsTranslations;
  minutes: CaptionMinutes | null;
  /** A 402 brings the server's view of the minutes */
  onUsage: (usage: CaptionMinutesUsage) => void;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  label: (code: string) => string;
  reload: () => Promise<void>;
  /** Switched off meanwhile (404 feature_off): the features are read again */
  onFeatureOff: () => void;
  onTranscriptGone: () => void;
  say: (text: string | null) => void;
}

export interface CaptionRuns {
  /** What is starting or being canceled; everything that starts something waits for it */
  busy: string | null;
  transcribe: (language: string) => Promise<boolean>;
  translate: (source: { language: string; versionId?: string }, languages: string[]) => Promise<boolean>;
  useTranscript: (language: string) => Promise<boolean>;
  cancel: (job: Pick<CaptionJobView, 'id' | 'kind'>) => Promise<void>;
}

export function useCaptionRuns({ videoId, lang, t, minutes, onUsage, confirm, label, reload, onFeatureOff, onTranscriptGone, say }: CaptionRunsOptions): CaptionRuns {
  const [busy, setBusy] = useState<string | null>(null);
  const unanswered = useRef(new Map<string, string>());

  /** Sends one press; its id is kept only while its outcome is unknown. */
  const send = useCallback(async <T,>(key: string, run: (requestId: string) => Promise<ActionResult<T>>): Promise<ActionResult<T>> => {
    const requestId = unanswered.current.get(key) ?? crypto.randomUUID();
    setBusy(key);
    const res = await run(requestId);
    setBusy(null);
    if (!res.ok && (res.status === 0 || res.status >= 500)) {
      unanswered.current.set(key, requestId);
      reportError(new Error(`caption run ${key} failed: ${res.error}`), { shown: true, status: res.status, extra: { videoId } });
    } else unanswered.current.delete(key);
    return res;
  }, [videoId]);

  /** What every start does with a refusal; `other` says the rest. */
  const refused = (res: Extract<ActionResult<unknown>, { ok: false }>, other: () => string, noMinutes: string | null = null): false => {
    if (res.status === 404 && res.error === FEATURE_OFF_CODE) onFeatureOff();
    else if (res.status === 402 && res.details?.usage) {
      onUsage(res.details.usage as CaptionMinutesUsage);
      say(noMinutes);
    } else say(other());
    return false;
  };

  const transcribe = async (language: string) => {
    say(null);
    if (!minutes || minutes.minutesNeeded === null) {
      say(t.jobs.notReady);
      return false;
    }
    const yes = await confirm({ title: t.jobs.confirmTitle, description: transcribeCostText(t, lang, minutes.usage, minutes.minutesNeeded), confirmLabel: t.jobs.action, danger: false });
    if (!yes) return false;
    const res = await send(`transcribe-${language}`, (id) => startCaptionJob(videoId, language, id));
    if (!res.ok) return refused(res, () => (res.error === 'video_not_ready' ? t.jobs.notReady : res.status === 503 ? t.jobs.paused : t.jobs.requestFailed));
    await reload();
    return true;
  };

  const translate = async (source: { language: string; versionId?: string }, languages: string[]) => {
    const tt = t.translate;
    say(null);
    if (!languages.length) return false;
    if (!minutes || minutes.minutesNeeded === null) {
      say(tt.notReady);
      return false;
    }
    const yes = await confirm({ title: tt.confirmTitle, description: `${translateCostText(t, lang, minutes.usage, minutes.minutesNeeded * languages.length)} ${tt.quranNote}`, confirmLabel: tt.confirm, cancelLabel: tt.cancel, danger: false });
    if (!yes) return false;
    const res = await send(`translate-${source.versionId ?? source.language}-${[...languages].sort().join('-')}`, (id) => startCaptionTranslation(videoId, source, languages, id));
    if (!res.ok) {
      const named = typeof res.details?.language === 'string' ? label(res.details.language) : '';
      return refused(res, () => {
        if (res.error === 'language_cap') return fillTemplate(lang, tt.languageCap, { max: typeof res.details?.max === 'number' ? res.details.max : minutes.translation?.maxLanguages ?? 0 });
        if (res.error === 'language_not_offered') return fillTemplate(lang, tt.languageNotOffered, { language: named });
        if (res.error === 'source_missing') return t.jobs.failed.source_missing;
        return res.error === 'video_not_ready' ? tt.notReady : tt.requestFailed;
      }, tt.noMinutes);
    }
    say(tt.started);
    await reload();
    return true;
  };

  const useTranscript = async (language: string) => {
    say(null);
    const res = await send(`claim-${language}`, (id) => claimReviewTranscript(videoId, language, id));
    if (!res.ok) {
      if (res.error === 'transcript_not_found' || res.error === FEATURE_OFF_CODE) onTranscriptGone();
      return refused(res, () => (res.error === 'transcript_not_found' ? t.claim.failed.transcript_gone : t.claim.requestFailed));
    }
    await reload();
    return true;
  };

  const cancel = async (job: Pick<CaptionJobView, 'id' | 'kind'>) => {
    const text = job.kind === 'translate' ? t.translate : t.jobs;
    const yes = await confirm({ title: text.cancelTitle, description: text.cancelBody, confirmLabel: text.cancelConfirm, cancelLabel: text.keep, danger: true });
    if (!yes) return;
    say(null);
    setBusy(`cancel-${job.id}`);
    const res = await cancelCaptionJob(videoId, job.id);
    setBusy(null);
    if (res.ok) say(job.kind === 'translate' ? t.translate.cancelled : t.jobs.cancelled);
    else {
      say(res.error === 'job_finishing' ? t.jobs.finishing : t.jobs.cancelFailed);
      if (res.status === 0 || res.status >= 500) reportError(new Error(`caption run cancel failed: ${res.error}`), { shown: true, status: res.status, extra: { videoId, jobId: job.id } });
    }
    await reload();
  };

  return { busy, transcribe, translate, useTranscript, cancel };
}
