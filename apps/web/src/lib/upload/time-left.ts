/**
 * A calm "time left": from the speed over the last ten minutes, moved a third of the way to each new
 * value, and shown in the steps of the texts (less than a minute, 2 minutes, 3 hours). What is shown
 * changes only when it has been another step for a while, or at once when a piece shows in the first minute that it is
 * clearly wrong. The first pieces of an unknown line and the time without a connection are not measured.
 * The same rules as in the apps (AlUmmahNowCore crates/aun-upload/src/line.rs).
 */
import { fillTemplate, type AppTranslations, type UploadTimeLeft as TimeLeftStep } from '@al-ummah/shared-types';

const WINDOW_MS = 600_000;
/** Longer without bytes than this (offline, paused): measured anew. */
const GAP_MS = 120_000;
const KNOWN_AFTER_MS = 5_000;
const HOLD_MS = 10_000;
const UPDATE_MS = 1_000;
/**
 * The first pieces on a line nothing is known about only find out how much it takes. They are small, and their
 * time is mostly the wait for a connection and an answer: counted as speed, minutes were shown as hours.
 */
const PROBES = 2;
/** From then on a new value only ever bends the one shown. */
const STEADY_AFTER_MS = 60_000;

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

const SECONDS = { soon: 0, minutes: 60, hours: 3600, days: 86_400 } as const;
/** The seconds in the middle of what a text says. */
const said = (step: TimeLeftStep) => (step.unit === 'soon' ? 30 : step.count * SECONDS[step.unit]);

const same = (a: TimeLeftStep | null, b: TimeLeftStep | null) => a?.unit === b?.unit && a?.count === b?.count;

export class TimeLeft {
  private samples: { at: number; position: number }[] = [];
  private smoothed: number | null = null;
  private shown: TimeLeftStep | null = null;
  private otherSince: number | null = null;
  private lastUpdate = 0;
  private probes = 0;
  private broken = false;
  private pieceEnded = false;

  /** A new upload. `lineKnown`: its first pieces are already as large as the line takes. */
  begins(lineKnown: boolean): void {
    this.reset();
    this.probes = lineKnown ? 0 : PROBES;
  }

  /** The server has a piece. */
  arrived(): void {
    if (this.probes > 0) this.probes--;
    this.pieceEnded = true;
  }

  /** The connection is gone. The time until bytes go again does not count, nor do the bytes sent twice. */
  broke(): void {
    this.broken = true;
  }

  /**
   * `position`: where the upload is, bytes on their way included. `flowing`: bytes went just now, it is not only
   * the server's answer. Returns what to show, null while it is not known.
   */
  update(position: number, total: number, now: number, flowing = true): TimeLeftStep | null {
    if (this.probes > 0) return null;
    // Measuring begins, and goes on after a break, when the connection stands
    if (!flowing && (this.broken || this.samples.length === 0)) return this.shown;
    const last = this.samples[this.samples.length - 1];
    if (last && now - last.at > GAP_MS) this.reset();
    else if (last && this.broken) {
      const [gap, bytes] = [now - last.at, position - last.position];
      this.samples = this.samples.map((s) => ({ at: s.at + gap, position: s.position + bytes }));
      this.lastUpdate = now;
      this.broken = false;
      return this.shown;
    } else if (last && now - this.lastUpdate < UPDATE_MS) return this.shown;
    this.broken = false;
    this.lastUpdate = now;
    this.samples.push({ at: now, position });
    while (this.samples.length > 2 && now - this.samples[0].at > WINDOW_MS) this.samples.shift();
    const first = this.samples[0];
    const elapsed = now - first.at;
    const gained = position - first.position;
    if (elapsed < KNOWN_AFTER_MS || gained <= 0) return this.shown;
    const estimate = ((total - position) * elapsed) / gained / 1000;
    const clearlyOff = this.shown !== null && Math.abs(estimate - said(this.shown)) > said(this.shown) / 4;
    if (this.pieceEnded && elapsed < STEADY_AFTER_MS && clearlyOff) {
      // One wait may have made it, and it would stay for long
      this.smoothed = estimate;
      this.shown = timeLeftStep(estimate);
      this.otherSince = null;
    }
    this.pieceEnded = false;
    this.smoothed = this.smoothed === null ? estimate : this.smoothed + (estimate - this.smoothed) / 3;
    this.settle(timeLeftStep(this.smoothed), now);
    return this.shown;
  }

  reset(): void {
    this.samples = [];
    this.smoothed = null;
    this.shown = null;
    this.otherSince = null;
    this.lastUpdate = 0;
    this.broken = false;
    this.pieceEnded = false;
  }

  private settle(step: TimeLeftStep, now: number): void {
    this.shown ??= step;
    if (same(step, this.shown)) {
      this.otherSince = null;
      return;
    }
    // Counted from the first other step: while the line gets slower or faster each step lasts only a moment
    this.otherSince ??= now;
    if (now - this.otherSince >= HOLD_MS) {
      this.shown = step;
      this.otherSince = null;
    }
  }
}
