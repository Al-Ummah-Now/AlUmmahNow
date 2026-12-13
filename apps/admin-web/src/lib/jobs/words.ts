/** The jobs dashboard's codes in words. A code it does not know is shown as the code: never hidden, never guessed. */
import type { AdminJobKind, JobLine, JobPipeline, JobState, JobStateFilter, JobSummary } from '@al-ummah/shared-types';
import { JOB_KIND_LABEL } from '@/lib/admin-jobs';
import type { MessageKey, Translator } from '@/i18n/translate';
import type { Locale } from '@/i18n/config';
import { count, share } from './numbers';

const word = (t: Translator, key: string): string | null => {
  const text = t(key as MessageKey);
  return text === key ? null : text;
};
/** Message keys hold no hyphen */
const camel = (code: string): string => code.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

export const pipelineText = (t: Translator, p: JobPipeline): string => t(`jobsDash.pipelines.${p}` as MessageKey);
export const stateText = (t: Translator, s: JobState | JobStateFilter): string => t(`jobsDash.states.${s}` as MessageKey);
export function kindText(t: Translator, kind: string): string {
  const admin = Object.prototype.hasOwnProperty.call(JOB_KIND_LABEL, kind) ? JOB_KIND_LABEL[kind as AdminJobKind] : null;
  return admin ? t(admin) : (word(t, `jobsDash.kinds.${camel(kind)}`) ?? kind);
}
export const reasonText = (t: Translator, code: string): string => word(t, `jobsDash.reasons.${code}`) ?? word(t, `shortsJobs.reasons.${code}`) ?? t('jobsDash.otherReason', { code });
/** A step inside a job; null when it has no words (the cost collector's job names, a message type) */
export const phaseText = (t: Translator, phase: string): string | null => word(t, `jobsDash.phases.${phase}`);

/** "Attempt 2 of 3, 68%"; empty for a job that ran but whose source does not count attempts */
export function attemptText(t: Translator, locale: Locale, job: Pick<JobSummary, 'state' | 'attempt' | 'maxAttempts' | 'progress'>): string {
  const n = count(locale, job.attempt);
  const tries = job.attempt ? (job.maxAttempts ? t('jobsDash.attemptOf', { n, max: count(locale, job.maxAttempts) }) : t('jobsDash.attempt', { n })) : job.state === 'queued' || job.state === 'waiting' ? t('jobsDash.notStarted') : null;
  const progress = job.state === 'running' && job.progress !== null ? share(locale, job.progress / 100) : null;
  return [tries, progress].filter(Boolean).join(t('common.sep'));
}

export function eventText(t: Translator, line: JobLine): string {
  const text = t(`jobsDash.events.${line.code}` as MessageKey);
  const more = line.reason ? reasonText(t, line.reason) : line.phase ? phaseText(t, line.phase) : null;
  return more && more !== text ? t('jobsDash.eventWith', { event: text, detail: more }) : text;
}

export type JobTone = 'neutral' | 'good' | 'info' | 'warn' | 'bad';
const TONES: Readonly<Record<JobState, JobTone>> = { queued: 'warn', waiting: 'warn', running: 'info', retrying: 'warn', cancelling: 'warn', succeeded: 'good', skipped: 'neutral', failed: 'bad', dlq: 'bad', cancelled: 'neutral' };
export const stateTone = (s: JobState): JobTone => TONES[s];
