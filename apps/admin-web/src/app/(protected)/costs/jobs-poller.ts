/**
 * How the Costs page keeps its runs current (GET /api/costs/jobs) while one is under way. Pure (timers,
 * visibility and the request are passed in), so its lifecycle is tested without a browser.
 *
 * - Polls every JOBS_POLL_MS with jitter (±20%), so many open tabs do not ask in step.
 * - Only while a run is live (queued, running or retrying, and moved in the last COST_JOB_STALE_MS);
 *   idle otherwise, and woken when a button adds a run.
 * - Paused while the tab is hidden: no request, no page refresh. Becoming visible polls at once
 *   (with a little jitter) and refreshes the figures if a run finished meanwhile.
 * - The server's list replaces the page's (reconcileRuns): runs it no longer returns are dropped.
 * - 401/403 (signed out, permission removed): stops for good. Other failures back off (doubling, at
 *   most BACKOFF_MAX_MS) and the next success goes back to the normal pace.
 */
import type { CostJobProgress } from '@al-ummah/shared-types';
import { anyActive, finishedSince, JOBS_POLL_MS, reconcileRuns } from './jobs-model';

export const BACKOFF_MAX_MS = 60_000;

export type RunsAnswer = { ok: true; data: CostJobProgress[] } | { ok: false; status: number };

export interface PollerDeps {
  fetchRuns(): Promise<RunsAnswer>;
  getRuns(): readonly CostJobProgress[];
  setRuns(next: CostJobProgress[]): void;
  /** Called when the page's runs change (a button added one): wakes an idle poller. Returns the unsubscribe. */
  onRunsChange(cb: () => void): () => void;
  /** Refreshes the page's figures (router.refresh()). */
  refresh(): void;
  hidden(): boolean;
  /** Calls back on every visibility change. Returns the unsubscribe. */
  onVisibility(cb: () => void): () => void;
  now(): number;
  random(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** A failed request worth logging (never a 401/403, which just stops). */
  warn?(what: string, detail: Record<string, unknown>): void;
}

export interface Poller {
  stop(): void;
  /** For tests and the page: idle (nothing live), waiting (a request is planned), paused (hidden), stopped. */
  state(): 'idle' | 'waiting' | 'paused' | 'stopped';
}

const jitter = (ms: number, random: number) => Math.round(ms * (0.8 + 0.4 * random));

export function startPolling(d: PollerDeps): Poller {
  let timer: unknown = null;
  let stopped = false;
  let inFlight = false;
  let failures = 0;
  // A run finished while the tab was hidden: refresh once it is visible again
  let refreshWhenVisible = false;

  const clear = () => {
    if (timer !== null) d.clearTimer(timer);
    timer = null;
  };

  const plan = (ms: number) => {
    clear();
    if (stopped) return;
    timer = d.setTimer(() => {
      timer = null;
      void tick();
    }, ms);
  };

  /** Plans the next request if there is something to wait for and the tab is visible. */
  const wake = (soon = false) => {
    if (stopped || inFlight || timer !== null || d.hidden() || !anyActive(d.getRuns(), d.now())) return;
    plan(jitter(soon ? 250 : JOBS_POLL_MS, d.random()));
  };

  async function tick(): Promise<void> {
    if (stopped) return;
    if (d.hidden()) return; // paused; onVisibility wakes it
    if (!anyActive(d.getRuns(), d.now())) return; // idle; onRunsChange wakes it
    inFlight = true;
    let answer: RunsAnswer | null = null;
    try {
      answer = await d.fetchRuns();
    } catch (error) {
      d.warn?.('[costs] Job progress request failed', { error: error instanceof Error ? error.message : String(error) });
    }
    inFlight = false;
    if (stopped) return;
    if (answer && !answer.ok && (answer.status === 401 || answer.status === 403)) {
      stop();
      return;
    }
    if (answer?.ok) {
      failures = 0;
      const before = d.getRuns();
      const next = reconcileRuns(before, answer.data, d.now());
      d.setRuns(next);
      if (finishedSince(before, next)) {
        if (d.hidden()) refreshWhenVisible = true;
        else d.refresh();
      }
      wake();
      return;
    }
    if (answer && !answer.ok && answer.status !== 0) d.warn?.('[costs] Job progress not read', { status: answer.status });
    failures++;
    if (!d.hidden() && anyActive(d.getRuns(), d.now())) plan(jitter(Math.min(BACKOFF_MAX_MS, JOBS_POLL_MS * 2 ** failures), d.random()));
  }

  const offRuns = d.onRunsChange(() => wake());
  const offVisibility = d.onVisibility(() => {
    if (d.hidden()) {
      clear();
      return;
    }
    if (refreshWhenVisible) {
      refreshWhenVisible = false;
      d.refresh();
    }
    wake(true);
  });

  function stop() {
    stopped = true;
    clear();
    offRuns();
    offVisibility();
  }

  wake();
  return {
    stop,
    state: () => (stopped ? 'stopped' : d.hidden() ? 'paused' : timer !== null || inFlight ? 'waiting' : 'idle'),
  };
}
