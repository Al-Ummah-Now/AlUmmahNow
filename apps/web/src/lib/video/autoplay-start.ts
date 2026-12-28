/**
 * Autoplay that starts in every browser (docs/specs/VIDEO-PLAYER.md section 7).
 *
 * With `autoplay` as 'muted', 'any' or 'play', Video.js calls play() on `loadstart`. While it still
 * sets the first source, play() waits for the next `loadstart` instead, and the mark that it does so
 * is cleared by a timer a moment after the source is set. Firefox can fire `loadstart` before that
 * timer: the call then waits for an event that has already been, and the stream loads but never
 * plays. A call that still waits once the timer has run is made again.
 */
interface AutoplayPlayerLike {
  on(type: string, fn: () => void): void;
  off(type: string, fn: () => void): void;
  setTimeout(fn: () => void, ms: number): number;
  play(): Promise<void> | undefined;
  /** Video.js's own: the call to play() that waits for `ready` or `loadstart` */
  waitToPlay_?: unknown;
}

export function startWaitingAutoplay(player: AutoplayPlayerLike): () => void {
  // Video.js's timer is 1 ms too and was set before the event, so it runs first
  const onLoadStart = () => {
    player.setTimeout(() => {
      // The browser may still refuse; Video.js reports that to whoever asked first
      if (player.waitToPlay_) player.play()?.catch(() => undefined);
    }, 1);
  };
  player.on('loadstart', onLoadStart);
  return () => player.off('loadstart', onLoadStart);
}
