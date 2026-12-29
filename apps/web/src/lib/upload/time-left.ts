/**
 * A calm "time left": from the speed over the last ten minutes, moved a third of the way to each new
 * value, and shown in the steps of the texts (less than a minute, 2 minutes, 3 hours). What is shown
 * changes only when the new step has held for a while.
 */
import { fillTemplate, type AppTranslations, type UploadTimeLeft as TimeLeftStep } from '@al-ummah/shared-types';

const WINDOW_MS = 600_000;
/** Longer without bytes than this (offline, paused): measured anew. */
const GAP_MS = 120_000;
const KNOWN_AFTER_MS = 5_000;
const HOLD_MS = 10_000;
const UPDATE_MS = 1_000;

export function timeLeftStep(seconds: number): TimeLeftStep {
  if (seconds < 60) return { unit: 'soon', count: 0 };
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return { unit: 'minutes', count: minutes };
  const hours = Math.round(seconds / 3600);
  if (hours < 24) return { unit: 'hours', count: Math.max(1, hours) };
  return { unit: 'days', count: Math.max(1, Math.round(seconds / 86_400)) };
}

export function timeLeftText(t: Pick<AppTranslations, 'uploadStatus'>, lang: string, step: TimeLeftStep): string {
  const texts = t.uploadStatus.line;
  if (step.unit === 'soon') return texts.leftSoon;
  const template = step.unit === 'minutes' ? texts.leftMinutes : step.unit === 'hours' ? texts.leftHours : texts.leftDays;
  return fillTemplate(lang, template, { count: step.count });
}

const same = (a: TimeLeftStep | null, b: TimeLeftStep | null) => a?.unit === b?.unit && a?.count === b?.count;

export class TimeLeft {
  private samples: { at: number; position: number }[] = [];
  private smoothed: number | null = null;
  private shown: TimeLeftStep | null = null;
  private candidate: { step: TimeLeftStep; since: number } | null = null;
  private lastUpdate = 0;

  /** `position`: where the upload is, bytes on their way included. Returns what to show, null while it is not known. */
  update(position: number, total: number, now: number): TimeLeftStep | null {
    const last = this.samples[this.samples.length - 1];
    if (last && now - last.at > GAP_MS) this.reset();
    else if (last && now - this.lastUpdate < UPDATE_MS) return this.shown;
    this.lastUpdate = now;
    this.samples.push({ at: now, position });
    while (this.samples.length > 2 && now - this.samples[0].at > WINDOW_MS) this.samples.shift();
    const first = this.samples[0];
    const elapsed = now - first.at;
    const gained = position - first.position;
    if (elapsed < KNOWN_AFTER_MS || gained <= 0) return this.shown;
    const estimate = ((total - position) * elapsed) / gained / 1000;
    this.smoothed = this.smoothed === null ? estimate : this.smoothed + (estimate - this.smoothed) / 3;
    this.settle(timeLeftStep(this.smoothed), now);
    return this.shown;
  }

  reset(): void {
    this.samples = [];
    this.smoothed = null;
    this.shown = null;
    this.candidate = null;
    this.lastUpdate = 0;
  }

  private settle(step: TimeLeftStep, now: number): void {
    if (this.shown === null) this.shown = step;
    if (same(step, this.shown)) {
      this.candidate = null;
      return;
    }
    if (!this.candidate || !same(step, this.candidate.step)) this.candidate = { step, since: now };
    if (now - this.candidate.since >= HOLD_MS) {
      this.shown = step;
      this.candidate = null;
    }
  }
}
