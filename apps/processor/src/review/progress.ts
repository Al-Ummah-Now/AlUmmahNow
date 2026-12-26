/**
 * Work that may take more than one queue run: a review (docs/specs/VIDEO-REVIEW.md §4), and
 * suggested Shorts (shorts/suggest.ts).
 *
 * A queue run is ended by the runtime after 15 minutes, with no log line and nothing to catch. So a
 * run stops itself well before that. Every finished step (one model call, or a pair on the same text)
 * is kept in a file, and the next run goes on from there: no step is paid for twice. The file is
 * deleted when the work ends. A review's is `progress-<reviewId>.json` next to its manifest, under the
 * prefix the review media purge empties (VR12), so a forgotten one goes with the frames.
 *
 * The run's budget reservation is in the file too: when the runtime does end a run, the next one
 * gives back what it had reserved and did not spend.
 */
import type { Logger } from '@al-ummah/logger';
import type { D1Database, VideoReviewScanPayload } from '@al-ummah/shared-types';
import { reserveBudget, settleBudget } from '../moderation/budget';
import { recordUsage } from '../moderation/usage';
import type { ReviewMediaBucket } from './pipeline';
import { ProviderError, type Usage } from './provider';
import { REVIEW_PROMPT_VERSION } from './store';

export const REVIEW_FEATURE = 'video_review';
/** No step starts after this much of a run: the longest one (3 minutes) still ends well inside the 15 */
export const REVIEW_RUN_MS = 9 * 60_000;
const SAVE_EVERY_MS = 20_000;

export type ProgressBucket = ReviewMediaBucket & {
  put?(key: string, value: string, options?: unknown): Promise<unknown>;
  delete?(key: string): Promise<unknown>;
};

/** The run's time is used up: the rest is for the next run. */
export class RunStopped extends Error {}

type CountedUsage = Usage & { calls?: number };

interface Reservation {
  at: number;
  estimate: number;
  spent: number;
}

interface Saved {
  /** The media and models the steps are about; steps of others are not used */
  about: string;
  steps: Record<string, unknown>;
  /** Everything spent so far, over all runs */
  neurons: number;
  models: string[];
  reservation?: Reservation;
}

export function progressKey(p: Pick<VideoReviewScanPayload, 'manifestKey' | 'reviewId' | 'trigger'>): string | null {
  if (!p.manifestKey || p.trigger === 'metadata_edit') return null;
  return `${p.manifestKey.slice(0, p.manifestKey.lastIndexOf('/') + 1)}progress-${p.reviewId}.json`;
}

/** `work`, or a retryable error once `ms` have passed. */
export async function within<T>(work: Promise<T>, ms: number, name: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProviderError(`${name}: no answer within ${ms / 1000} s`, true)), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** One row per model, so a checkpoint is a few writes however many calls it covers. */
function byModel(usage: CountedUsage[]): CountedUsage[] {
  const sums = new Map<string, Required<CountedUsage>>();
  for (const u of usage) {
    const sum = sums.get(u.model) ?? { model: u.model, inputUnits: 0, outputUnits: 0, calls: 0 };
    sum.inputUnits += u.inputUnits;
    sum.outputUnits += u.outputUnits;
    sum.calls += u.calls ?? 1;
    sums.set(u.model, sum);
  }
  return [...sums.values()];
}

/** Whose work it is, and where it is kept. */
export interface RunSpec {
  /** The review's or the job's id, for the logs */
  id: string;
  /** The progress file; null: the work must fit in one run */
  key: string | null;
  /** What the steps are about (media, text, models): kept steps about anything else are not used */
  about: string;
  /** The budget and usage rows the calls are booked under */
  feature: string;
}

export const reviewRunSpec = (p: VideoReviewScanPayload): RunSpec => ({
  id: p.reviewId,
  key: progressKey(p),
  about: JSON.stringify([p.manifestKey, p.settings.models, REVIEW_PROMPT_VERSION]),
  feature: REVIEW_FEATURE,
});

export interface RunDeps {
  db: D1Database;
  media: ProgressBucket | undefined;
  logger: Logger;
  now: number;
  /** True once no further step may start */
  shouldStop: () => boolean;
}

export class SavedRun {
  /** Calls append here as they finish; a checkpoint books them */
  readonly usage: CountedUsage[] = [];
  /** A step was finished in this run */
  progressed = false;
  private lastSave = Date.now();
  private saving: Promise<void> = Promise.resolve();

  private constructor(
    private readonly deps: RunDeps,
    private readonly key: string | null,
    private readonly state: Saved,
    private readonly spec: RunSpec,
  ) {}

  /** `ignoreUnreadable`: the last attempt starts from nothing rather than not at all. */
  static async open(spec: RunSpec, deps: RunDeps, ignoreUnreadable: boolean): Promise<SavedRun> {
    const key = deps.media?.put ? spec.key : null;
    const { about } = spec;
    const fresh: Saved = { about, steps: {}, neurons: 0, models: [] };
    let saved: Saved | null = null;
    try {
      const object = key ? await deps.media?.get(key) : null;
      if (object) saved = JSON.parse(await object.text()) as Saved;
    } catch (error) {
      if (!ignoreUnreadable) throw error;
      deps.logger.warn('[Progress] Saved progress unreadable; starting over', { feature: spec.feature, id: spec.id, error: error instanceof Error ? error.message : String(error) });
    }
    const usable = saved?.about === about ? saved : saved ? { ...saved, about, steps: {} } : fresh;
    return new SavedRun(deps, key, usable, spec);
  }

  /** An earlier run left finished steps */
  get resumed(): boolean {
    return !this.progressed && Object.keys(this.state.steps).length > 0;
  }
  /** Another run can go on from here */
  get resumable(): boolean {
    return this.key !== null;
  }
  get neurons(): number {
    return this.state.neurons;
  }
  get models(): string[] {
    return this.state.models;
  }

  has(step: string): boolean {
    return Object.hasOwn(this.state.steps, step);
  }

  /** The step's kept result, or `work`'s, which then is kept. No `limitMs`: the call has a limit of its own (runModel). */
  async step<T>(name: string, limitMs: number | null, work: () => Promise<T>): Promise<T> {
    if (this.has(name)) return this.state.steps[name] as T;
    if (this.deps.shouldStop()) throw new RunStopped();
    const result = await (limitMs === null ? work() : within(work(), limitMs, name.split(':')[0]!));
    this.state.steps[name] = result;
    this.progressed = true;
    if (Date.now() - this.lastSave >= SAVE_EVERY_MS) {
      this.lastSave = Date.now();
      await this.save().catch((error: unknown) => this.warn('Progress not saved', error));
    }
    return result;
  }

  /** Reserves the run's worst case; false when the day's budget is used up. */
  async reserve(cap: number | null, estimate: number): Promise<boolean> {
    if (!(await reserveBudget(this.deps.db, cap, estimate, this.deps.now, this.spec.feature))) return false;
    this.state.reservation = { at: this.deps.now, estimate, spent: 0 };
    await this.save();
    return true;
  }

  /** Gives back what is reserved and was not spent: this run's, or that of a run the runtime ended. */
  async release(): Promise<void> {
    if (!this.state.reservation) return;
    await this.save();
    const { at, estimate, spent } = this.state.reservation;
    delete this.state.reservation;
    // Out of the file first: a run that ends between the two leaves too much reserved, never too little
    await this.save();
    await settleBudget(this.deps.db, estimate, spent, at, this.spec.feature);
  }

  /** The work has ended. */
  async remove(): Promise<void> {
    await this.saving.catch(() => undefined);
    if (this.key) await this.deps.media?.delete?.(this.key).catch((error: unknown) => this.warn('Progress not deleted', error));
  }

  private save(): Promise<void> {
    this.saving = this.saving.catch(() => undefined).then(() => this.write());
    return this.saving;
  }

  private async write(): Promise<void> {
    const { db, logger, now, media } = this.deps;
    const usage = byModel(this.usage.splice(0));
    try {
      for (let u = usage[0]; u; usage.shift(), u = usage[0]) {
        const spent = u.model.startsWith('fixture/') ? 0 : await recordUsage(db, logger, { model: u.model, inputTokens: u.inputUnits, outputTokens: u.outputUnits, surface: this.spec.feature, feature: this.spec.feature, calls: u.calls }, now);
        this.state.neurons += spent;
        if (this.state.reservation) this.state.reservation.spent += spent;
        if (!this.state.models.includes(u.model)) this.state.models.push(u.model);
      }
    } finally {
      this.usage.unshift(...usage);
    }
    if (this.key) await media?.put?.(this.key, JSON.stringify(this.state), { httpMetadata: { contentType: 'application/json' } });
  }

  private warn(what: string, error: unknown): void {
    this.deps.logger.warn(`[Progress] ${what}`, { feature: this.spec.feature, id: this.spec.id, error: error instanceof Error ? error.message : String(error) });
  }
}

/** `work` over `items`, at most `limit` at a time, results in order. The first error ends it once the calls in flight have. */
export async function inParallel<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  const errors: unknown[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length && !errors.length) {
      const i = next++;
      try {
        results[i] = await work(items[i]!, i);
      } catch (error) {
        errors.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  // A real failure says more than the stop that may have come with it
  if (errors.length) throw errors.find((e) => !(e instanceof RunStopped)) ?? errors[0];
  return results;
}
