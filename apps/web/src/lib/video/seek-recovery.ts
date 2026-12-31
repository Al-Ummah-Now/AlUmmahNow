/**
 * A seek that never finishes is tried again.
 *
 * Firefox (Media Source playback through VHS) was seen to drop a seek made as the player paused:
 * Video.js logged an error, the spinner stayed and the position never reached the target, with
 * every segment fetched (Player E2E, controls › "a seek made as the player pauses", #1137). VHS's
 * playback watcher only fixes stalls while playing, so a paused player stayed stuck. Viewers
 * pause and seek in one step all the time (chapter jumps, resume, the seek keys).
 *
 * A seek still pending after `stuckAfterMs` is stuck when its target is already buffered, or when
 * nothing was downloaded since the last check (`progress`: VHS's media bytes transferred); the same
 * target is then sought again. A seek whose data is still arriving is left alone: a re-seek would restart
 * that download on a slow connection.
 *
 * It is tried for as long as it stays stuck, so a viewer is never left on a still picture for good; after the
 * second try the waits double, up to `SEEK_LONGEST_WAIT_MS`. One case is only watched after `SEEK_UNLOADED_TRIES`:
 * the target is not buffered and no request failed. `progress` only counts finished segments, so that is a slow
 * download, and each further try would throw it away. After a failed request VHS does not ask again by itself
 * (`failed`), so such a seek is tried on, and at once when the browser says the network is back.
 */

export interface SeekablePlayer {
  on(event: 'seeking' | 'seeked' | 'loadstart' | 'dispose', handler: () => void): void;
  off(event: 'seeking' | 'seeked' | 'loadstart', handler: () => void): void;
  seeking(): boolean;
  buffered(): TimeRanges;
  currentTime(): number;
  currentTime(seconds: number): void;
  isDisposed(): boolean;
}

export const SEEK_STUCK_AFTER_MS = 4000;
export const SEEK_LONGEST_WAIT_MS = 10_000;
export const SEEK_UNLOADED_TRIES = 2;
/** Seconds; the browser may round what it was asked for */
const SAME_PLACE = 0.1;
/** One stuck viewer is told twice, not at every try */
const REPORTED_TRIES = 2;

/** Whether `time` lies in one of the buffered ranges */
export function isBuffered(ranges: TimeRanges, time: number): boolean {
  for (let i = 0; i < ranges.length; i++) {
    if (time >= ranges.start(i) && time <= ranges.end(i)) return true;
  }
  return false;
}

export function recoverStuckSeeks(
  player: SeekablePlayer,
  opts: {
    stuckAfterMs?: number;
    /** A counter that grows while media data arrives (NaN when unknown, e.g. native HLS) */
    progress?: () => number;
    /** A counter that grows when a media request fails or is broken off for taking too long */
    failed?: () => number;
    /** The first two tries of a seek */
    onRetry?: (target: number, attempt: number) => void;
  } = {},
): () => void {
  const stuckAfterMs = opts.stuckAfterMs ?? SEEK_STUCK_AFTER_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let target = 0;
  let retries = 0;
  // Our own re-seek fires `seeking` again, a moment later: a seek to the same place while that one is unfinished goes on
  // with its count. Taken for a new one, it was tried again every 4 s for ever, also when each try cut a download off
  let unfinished = false;
  let lastProgress = NaN;
  // Failed requests before this seek, or before the wait in which data last arrived for it
  let failedBefore = NaN;
  let lastFailed = NaN;
  const read = (counter?: () => number) => {
    try {
      return counter?.() ?? NaN;
    } catch {
      return NaN;
    }
  };
  const requestFailed = () => read(opts.failed) > failedBefore;

  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const seekAgain = () => {
    retries += 1;
    if (retries <= REPORTED_TRIES) opts.onRetry?.(target, retries);
    player.currentTime(target);
    timer = setTimeout(check, Math.min(stuckAfterMs * 2 ** Math.max(0, retries - 1), Math.max(stuckAfterMs, SEEK_LONGEST_WAIT_MS)));
  };

  const check = () => {
    timer = null;
    if (player.isDisposed() || !player.seeking()) {
      unfinished = false;
      return;
    }
    const progress = read(opts.progress);
    const downloading = !Number.isFinite(progress) || !Number.isFinite(lastProgress) || progress !== lastProgress;
    if (downloading) failedBefore = lastFailed;
    lastFailed = read(opts.failed);
    lastProgress = progress;
    // Data still arriving (or no way to tell): slow, not stuck; check again later
    if (!isBuffered(player.buffered(), target) && (downloading || (retries >= SEEK_UNLOADED_TRIES && !requestFailed()))) {
      timer = setTimeout(check, stuckAfterMs);
      return;
    }
    seekAgain();
  };

  const onSeeking = () => {
    const to = player.currentTime();
    if (unfinished && Math.abs(to - target) < SAME_PLACE) return;
    clear();
    target = to;
    unfinished = true;
    retries = 0;
    lastProgress = read(opts.progress);
    failedBefore = lastFailed = read(opts.failed);
    timer = setTimeout(check, stuckAfterMs);
  };
  const onSeeked = () => {
    unfinished = false;
    clear();
  };
  // Another video: a seek to the same second is a new one
  const onLoadStart = () => { unfinished = false; };

  // The wait may be long by now, and what failed can work again
  const onOnline = () => {
    if (!unfinished || player.isDisposed() || !player.seeking() || !requestFailed()) return;
    clear();
    seekAgain();
  };
  const onDispose = () => {
    clear();
    window.removeEventListener('online', onOnline);
  };

  window.addEventListener('online', onOnline);
  player.on('seeking', onSeeking);
  player.on('seeked', onSeeked);
  player.on('loadstart', onLoadStart);
  player.on('dispose', onDispose);
  return () => {
    onDispose();
    player.off('seeking', onSeeking);
    player.off('seeked', onSeeked);
    player.off('loadstart', onLoadStart);
  };
}
