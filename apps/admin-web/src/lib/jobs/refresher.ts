/**
 * When the jobs dashboard reads again (docs/admin/JOBS-DASHBOARD.md, Live updates). Live: a hint asks for one
 * read, at most one per `gapMs`. Not live: it reads after 5, 10, 20, 40, then every 60 seconds. Hidden or
 * offline: not at all, and once at once when it is back. One read at a time. Pure: the clock is given.
 */
export interface RefresherDeps {
  /** Reads and settles; it never throws */
  run: () => Promise<void>;
  /** Shortest time between two reads a hint asked for */
  gapMs: number;
  /** The tab is visible and the browser online */
  ready: () => boolean;
  now?: () => number;
  random?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

export const POLL_STEPS_MS = [5_000, 10_000, 20_000, 40_000, 60_000] as const;
/** A fifth either way, so tabs that lost the socket together do not read together */
export const pollDelay = (tries: number, random: () => number = Math.random): number => Math.round(POLL_STEPS_MS[Math.min(tries, POLL_STEPS_MS.length - 1)]! * (0.8 + random() * 0.4));

export class Refresher {
  private readonly d: Required<RefresherDeps>;
  private timer: unknown = null;
  private lastStart = -Infinity;
  private busy = false;
  private dirty = false;
  private live = false;
  private tries = 0;
  private stopped = false;

  constructor(deps: RefresherDeps) {
    this.d = { now: () => Date.now(), random: Math.random, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), ...deps };
  }

  /** Something changed: read soon */
  hint(): void {
    this.dirty = true;
    this.plan();
  }
  /** Read now: the first read, new filters, Reconnect, an action taken, the tab or the network back */
  now(): void {
    this.lastStart = -Infinity;
    this.tries = 0;
    this.hint();
  }
  /** Back on the socket: what changed meanwhile had no hint, so read once */
  setLive(live: boolean): void {
    if (live === this.live) return;
    this.live = live;
    if (live) this.now();
    else this.plan();
  }
  stop(): void {
    this.stopped = true;
    this.unplan();
  }
  /** The owner mounted again (React runs effects twice in development) */
  start(): void {
    this.stopped = false;
    this.now();
  }

  private unplan(): void {
    if (this.timer !== null) this.d.clearTimeout(this.timer);
    this.timer = null;
  }
  private plan(): void {
    this.unplan();
    if (this.stopped || this.busy || !this.d.ready()) return;
    const wait = this.dirty ? Math.max(0, this.lastStart + this.d.gapMs - this.d.now()) : this.live ? null : pollDelay(this.tries, this.d.random);
    if (wait === null) return;
    this.timer = this.d.setTimeout(() => void this.fire(), wait);
  }
  private async fire(): Promise<void> {
    this.timer = null;
    if (this.stopped || this.busy || !this.d.ready()) return;
    this.busy = true;
    if (!this.dirty) this.tries++;
    this.dirty = false;
    this.lastStart = this.d.now();
    try {
      await this.d.run();
    } finally {
      this.busy = false;
      this.plan();
    }
  }
}
