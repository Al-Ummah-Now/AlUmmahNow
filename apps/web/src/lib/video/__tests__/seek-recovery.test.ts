import { isBuffered, recoverStuckSeeks, SEEK_LONGEST_WAIT_MS, SEEK_UNLOADED_TRIES, SEEK_STUCK_AFTER_MS, type SeekablePlayer } from '../seek-recovery';

function ranges(...spans: Array<[number, number]>): TimeRanges {
  return { length: spans.length, start: (i: number) => spans[i][0], end: (i: number) => spans[i][1] } as TimeRanges;
}

/** A Video.js-like player whose seeks only finish when the test says so. Like a browser, it tells of a seek a moment later. */
function fakePlayer() {
  const handlers: Record<string, Array<() => void>> = {};
  const state = { time: 0, seeking: false, buffered: ranges(), disposed: false, seeks: [] as number[] };
  const emit = (e: string) => (handlers[e] ?? []).slice().forEach((h) => h());
  const player = {
    on: (e: string, h: () => void) => void (handlers[e] = [...(handlers[e] ?? []), h]),
    off: (e: string, h: () => void) => void (handlers[e] = (handlers[e] ?? []).filter((x) => x !== h)),
    seeking: () => state.seeking,
    buffered: () => state.buffered,
    isDisposed: () => state.disposed,
    currentTime: ((t?: number) => {
      if (t === undefined) return state.time;
      state.time = t;
      state.seeking = true;
      state.seeks.push(t);
      setTimeout(() => emit('seeking'), 0);
      return undefined;
    }) as SeekablePlayer['currentTime'],
  } as unknown as SeekablePlayer;
  return { player, state, finishSeek: () => { state.seeking = false; emit('seeked'); }, emit };
}

describe('recoverStuckSeeks', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('leaves a seek that finishes alone', () => {
    const { player, state, finishSeek } = fakePlayer();
    recoverStuckSeeks(player);
    player.currentTime(61);
    finishSeek();
    jest.advanceTimersByTime(SEEK_STUCK_AFTER_MS * 3);
    expect(state.seeks).toEqual([61]);
  });

  it('seeks again when the target is buffered but the seek never finishes, less and less often but for as long as it takes', () => {
    const { player, state, finishSeek } = fakePlayer();
    const onRetry = jest.fn();
    recoverStuckSeeks(player, { onRetry });
    state.buffered = ranges([40, 90]);
    player.currentTime(61);
    jest.advanceTimersByTime(SEEK_STUCK_AFTER_MS);
    expect(state.seeks).toEqual([61, 61]);
    expect(onRetry).toHaveBeenCalledWith(61, 1);
    // 4 s after the first try, then 8 s, then every 10 s
    for (const wait of [4000, 8000, 10_000, 10_000, 10_000]) {
      const before = state.seeks.length;
      jest.advanceTimersByTime(wait - 1);
      expect(state.seeks).toHaveLength(before);
      jest.advanceTimersByTime(1);
      expect(state.seeks).toHaveLength(before + 1);
    }
    expect(onRetry).toHaveBeenCalledTimes(2);
    finishSeek();
    const tries = state.seeks.length;
    jest.advanceTimersByTime(SEEK_LONGEST_WAIT_MS * 3);
    expect(state.seeks).toHaveLength(tries);
  });

  it('seeks again when nothing is downloading (the loader stopped)', () => {
    const { player, state } = fakePlayer();
    // The byte count never moves: nothing is downloading
    recoverStuckSeeks(player, { progress: () => 1000 });
    player.currentTime(61); // not buffered
    jest.advanceTimersByTime(SEEK_STUCK_AFTER_MS);
    expect(state.seeks).toEqual([61, 61]);
  });

  it('on a line slower than the waits: two tries, then no more until the target is loaded', () => {
    const { player, state } = fakePlayer();
    recoverStuckSeeks(player, { progress: () => 1000, failed: () => 3 }); // failures from before this seek
    player.currentTime(61);
    jest.advanceTimersByTime(60 * 60_000);
    expect(state.seeks).toHaveLength(1 + SEEK_UNLOADED_TRIES);
    // The target is there now, but the seek still hangs
    state.buffered = ranges([60, 70]);
    jest.advanceTimersByTime(SEEK_STUCK_AFTER_MS);
    expect(state.seeks).toHaveLength(2 + SEEK_UNLOADED_TRIES);
  });

  it('offline: goes on trying, less and less often, and at once when the network is back', () => {
    const { player, state, finishSeek } = fakePlayer();
    let failed = 0;
    recoverStuckSeeks(player, { progress: () => 1000, failed: () => failed });
    player.currentTime(61);
    jest.advanceTimersByTime(0); // `seeking`
    failed = 1; // and never more: a later try may fail on the playlist, which is not counted
    jest.advanceTimersByTime(4000 + 4000 + 8000 + 10_000);
    expect(state.seeks).toHaveLength(5);
    jest.advanceTimersByTime(10 * SEEK_LONGEST_WAIT_MS);
    expect(state.seeks).toHaveLength(15);
    jest.advanceTimersByTime(1000);
    window.dispatchEvent(new Event('online'));
    expect(state.seeks).toHaveLength(16);
    jest.advanceTimersByTime(SEEK_LONGEST_WAIT_MS - 1);
    expect(state.seeks).toHaveLength(16);
    finishSeek();
    window.dispatchEvent(new Event('online'));
    expect(state.seeks).toHaveLength(16);
  });

  it('a request that failed before data arrived no longer counts', () => {
    const { player, state } = fakePlayer();
    let bytes = 0;
    let failed = 0;
    recoverStuckSeeks(player, { progress: () => bytes, failed: () => failed });
    player.currentTime(61);
    jest.advanceTimersByTime(0);
    failed = 1;
    jest.advanceTimersByTime(8000); // two tries
    bytes = 5000;
    jest.advanceTimersByTime(60 * 60_000);
    expect(state.seeks).toHaveLength(1 + SEEK_UNLOADED_TRIES);
  });

  it('offline in the same moment the last data came in: the failure still counts', () => {
    const { player, state } = fakePlayer();
    let bytes = 0;
    let failed = 0;
    recoverStuckSeeks(player, { progress: () => bytes, failed: () => failed });
    player.currentTime(61);
    jest.advanceTimersByTime(0);
    bytes = 5000;
    failed = 1;
    jest.advanceTimersByTime(5 * 60_000);
    expect(state.seeks.length).toBeGreaterThan(1 + SEEK_UNLOADED_TRIES);
  });

  it('after many tries still stops for another video, and goes with a new seek', () => {
    const { player, state } = fakePlayer();
    recoverStuckSeeks(player);
    state.buffered = ranges([0, 90]);
    player.currentTime(61);
    jest.advanceTimersByTime(120_000);
    state.seeks.length = 0;
    player.currentTime(20);
    jest.advanceTimersByTime(SEEK_STUCK_AFTER_MS);
    expect(state.seeks).toEqual([20, 20]);
    // Another source: the browser drops the seek, without `seeked`
    state.seeking = false;
    jest.advanceTimersByTime(120_000);
    expect(state.seeks).toEqual([20, 20]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('waits while the data is still arriving (a slow connection), however long it takes', () => {
    const { player, state } = fakePlayer();
    let bytes = 0;
    recoverStuckSeeks(player, { progress: () => bytes });
    player.currentTime(61);
    jest.advanceTimersByTime(0); // `seeking`
    for (let i = 0; i < 5; i++) {
      bytes += 50_000;
      jest.advanceTimersByTime(SEEK_STUCK_AFTER_MS);
    }
    expect(state.seeks).toEqual([61]);
  });

  it('without a progress signal (native HLS) only a buffered target counts as stuck', () => {
    const { player, state } = fakePlayer();
    recoverStuckSeeks(player);
    player.currentTime(61);
    jest.advanceTimersByTime(SEEK_STUCK_AFTER_MS * 3);
    expect(state.seeks).toEqual([61]);
    state.buffered = ranges([60, 70]);
    jest.advanceTimersByTime(SEEK_STUCK_AFTER_MS);
    expect(state.seeks).toEqual([61, 61]);
  });

  it('a new seek by the viewer starts over at its own target', () => {
    const { player, state } = fakePlayer();
    recoverStuckSeeks(player);
    state.buffered = ranges([0, 90]);
    player.currentTime(61);
    jest.advanceTimersByTime(SEEK_STUCK_AFTER_MS - 1);
    player.currentTime(20);
    jest.advanceTimersByTime(SEEK_STUCK_AFTER_MS);
    expect(state.seeks).toEqual([61, 20, 20]);
  });

  it('stops after dispose or cleanup', () => {
    const { player, state, emit } = fakePlayer();
    const stop = recoverStuckSeeks(player);
    state.buffered = ranges([0, 90]);
    player.currentTime(61);
    jest.advanceTimersByTime(0); // `seeking`
    emit('dispose');
    jest.advanceTimersByTime(SEEK_STUCK_AFTER_MS * 2);
    expect(state.seeks).toEqual([61]);
    stop();
    window.dispatchEvent(new Event('online'));
    player.currentTime(30);
    jest.advanceTimersByTime(SEEK_STUCK_AFTER_MS * 2);
    expect(state.seeks).toEqual([61, 30]);
  });

  it('the same second of another video is a new seek', () => {
    const { player, state, emit } = fakePlayer();
    const onRetry = jest.fn();
    recoverStuckSeeks(player, { onRetry });
    state.buffered = ranges([0, 90]);
    player.currentTime(0);
    jest.advanceTimersByTime(60_000);
    onRetry.mockClear();
    emit('loadstart');
    player.currentTime(0);
    jest.advanceTimersByTime(SEEK_STUCK_AFTER_MS);
    expect(onRetry).toHaveBeenCalledWith(0, 1);
  });

  it('isBuffered reads every range', () => {
    expect(isBuffered(ranges([0, 10], [50, 70]), 61)).toBe(true);
    expect(isBuffered(ranges([0, 10]), 61)).toBe(false);
  });
});
