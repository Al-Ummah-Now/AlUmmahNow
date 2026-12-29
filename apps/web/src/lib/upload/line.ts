/**
 * What the internet line can do, measured while uploads send: the speed, whether to say it is slow,
 * whether videos go one at a time, and how large the next piece may be. The numbers are the ones the
 * apps use (AlUmmahNowCore crates/aun-upload/src/line.rs), so every client behaves alike.
 */

const KIB = 1024;

/**
 * A piece is at most this much sending. The server gets a piece only when its last byte is there, so a
 * break costs the whole piece. On a slow line that breaks every 20 to 90 s, 10 s pieces send 1.06 to 1.11
 * times the file, 25 s pieces 1.24 to 1.30 times (docs/media-delivery/SLOW-UPLOADS.md).
 */
export const PIECE_SECONDS = 10;
/** The smallest piece when the server names none (`minChunkSize`). */
export const SMALLEST_PIECE_BYTES = 64 * KIB;
/** The next piece grows by at most this factor, on a line that is not good. */
const GROWTH = 4;

export interface PieceLimits {
  min: number;
  max: number;
}

/**
 * `own`: the largest piece of this browser. The `chunkSize` a server recommends is not a limit: for Bunny it
 * is 5 MB, and a fast line needs 50 MB pieces there too (README "Chunk size"). On a slow line the pieces
 * are far below both.
 */
export function pieceLimits(own: number, server: { minChunkSize?: number } = {}): PieceLimits {
  const min = server.minChunkSize && server.minChunkSize > 0 ? server.minChunkSize : SMALLEST_PIECE_BYTES;
  return { min: Math.min(min, own), max: own };
}

/** Below this the line is slow (2 Mbit/s); good again only well above it, so it does not flip back and forth. */
export const SLOW_BYTES_PER_SECOND = 250_000;
export const GOOD_BYTES_PER_SECOND = SLOW_BYTES_PER_SECOND * 1.5;
/** "Your internet is slow" shows after this long on a slow line, and goes after this long on a good one. */
export const SLOW_TOLD_AFTER_MS = 60_000;
/** Videos go one at a time once the line has been slow for this long. */
const ONE_AT_A_TIME_AFTER_MS = 10_000;

const SPEED_WINDOW_MS = 30_000;
const SPEED_KNOWN_AFTER_MS = 4_000;
/** Two samples further apart than this had no sending between them (paused, offline). */
const SENDING_GAP_MS = 60_000;

/**
 * On a slow line a piece is also at most this share of the file. The first breaks come before their
 * rhythm is known, and closing the page costs the piece on its way: on a short file 10 s of sending are
 * a large part of it.
 */
const PIECES_OF_A_FILE = 16;

/** The limits for one file on this line; nothing changes on a good line. */
export function limitsForFile(limits: PieceLimits, fileBytes: number, bytesPerSecond: number | null): PieceLimits {
  if (bytesPerSecond === null || bytesPerSecond >= SLOW_BYTES_PER_SECOND) return limits;
  return { min: limits.min, max: Math.max(limits.min, Math.min(limits.max, Math.ceil(fileBytes / PIECES_OF_A_FILE))) };
}

/** What a line carries in `seconds`, within the limits. */
function carried(bytesPerSecond: number, seconds: number, { min, max }: PieceLimits): number {
  return Math.min(max, Math.max(min, Math.round(bytesPerSecond * seconds)));
}

/** The size of the next piece at a measured speed. `seconds`: how long it may take (line-memory.ts). */
export function nextPieceBytes(current: number, bytesPerSecond: number, seconds: number, limits: PieceLimits): number {
  const fits = carried(bytesPerSecond, seconds, limits);
  // A small piece is mostly waiting for the answer: a fast line would grow in steps that each cost a second
  return bytesPerSecond >= GOOD_BYTES_PER_SECOND ? fits : Math.min(fits, Math.max(limits.min, current * GROWTH));
}

/** The size after a break: at most half, and no more than the line carries between two breaks. */
export function pieceBytesAfterBreak(current: number, bytesPerSecond: number | null, seconds: number, limits: PieceLimits): number {
  const half = Math.max(limits.min, Math.round(current / 2));
  return Math.min(current, half, bytesPerSecond ? carried(bytesPerSecond, seconds, limits) : half);
}

/** The first piece of an upload: what the line did before, else the smallest one, which measures it. */
export function firstPieceBytes(bytesPerSecond: number | null, seconds: number, limits: PieceLimits): number {
  return bytesPerSecond ? carried(bytesPerSecond, seconds, limits) : limits.min;
}

export function browserConnection(): EventTarget | undefined {
  return typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { connection?: EventTarget }).connection;
}

/**
 * How long a silent connection is waited for: at least 45 s, and twice the time the piece needs at the
 * measured speed. Repeated silence doubles it, so a line that only stutters is not cut again and again.
 */
export function silenceLimitMs(pieceBytes: number, bytesPerSecond: number | null, silencesInARow = 0): number {
  const base = bytesPerSecond ? Math.max(45_000, (2 * pieceBytes * 1000) / bytesPerSecond) : 98_000;
  return Math.min(300_000, base * 2 ** Math.min(silencesInARow, 3));
}

/**
 * After the last byte of a file the server hands the whole file over, and answers only then: up to a minute
 * and more. On a good line that wait is not a dead connection.
 */
export function lastAnswerLimitMs(silenceMs: number, bytesPerSecond: number | null): number {
  return bytesPerSecond !== null && bytesPerSecond >= GOOD_BYTES_PER_SECOND ? Math.max(silenceMs, 180_000) : silenceMs;
}

/**
 * The same for the question where the upload is, which is a few hundred bytes. The browser may ask it over
 * another connection of the page that died with the first one, and has up to five of those: each costs
 * this long once. After them it doubles, for a line that really needs longer to answer.
 */
export function questionSilenceLimitMs(silencesInARow: number): number {
  return Math.min(300_000, 10_000 * 2 ** Math.max(0, Math.min(silencesInARow, 11) - 6));
}

/** Bytes per second over the last half minute of sending. */
export class SpeedMeter {
  private samples: { at: number; bytes: number }[] = [];

  add(bytes: number, now: number): void {
    const last = this.samples[this.samples.length - 1];
    if (last && now - last.at > SENDING_GAP_MS) this.samples = [];
    // Progress comes many times a second on a fast line: one sample for each quarter second is enough
    if (last && this.samples.length > 1 && now - last.at < 250) last.bytes += bytes;
    else this.samples.push({ at: now, bytes });
    while (this.samples.length > 2 && now - this.samples[0].at > SPEED_WINDOW_MS) this.samples.shift();
  }

  /** null until a few seconds were measured. */
  speed(now: number): number | null {
    if (this.samples.length < 2) return null;
    const elapsed = now - this.samples[0].at;
    if (elapsed < SPEED_KNOWN_AFTER_MS) return null;
    // The first sample only marks the start: its bytes were sent before it
    const bytes = this.samples.slice(1).reduce((sum, s) => sum + s.bytes, 0);
    return (bytes * 1000) / elapsed;
  }

  reset(): void {
    this.samples = [];
  }
}

export interface LineState {
  /** Say "Your internet is slow" */
  slow: boolean;
  /** Send one video at a time */
  oneAtATime: boolean;
}

/** The line all uploads of the page share. `tick` is called about once a second while something is sent. */
export class UploadLine {
  private readonly meter = new SpeedMeter();
  private state: LineState = { slow: false, oneAtATime: false };
  private slowMs = 0;
  private goodMs = 0;
  private lastTick: number | null = null;

  /** `before`: bytes per second of an earlier page. On a slow line videos go one at a time from the start. */
  constructor(private readonly onChange?: (state: LineState) => void, before: number | null = null) {
    if (before !== null && before < SLOW_BYTES_PER_SECOND) this.state = { slow: false, oneAtATime: true };
  }

  current(): LineState {
    return this.state;
  }

  sent(bytes: number, now: number): void {
    if (bytes > 0) this.meter.add(bytes, now);
  }

  /** `sending`: an upload has a request on its way. Waiting for internet is not a slow line. */
  tick(now: number, sending: boolean): void {
    const elapsed = this.lastTick === null ? 0 : Math.min(now - this.lastTick, 5_000);
    this.lastTick = now;
    if (!sending) return;
    const speed = this.meter.speed(now);
    if (speed === null) return;
    if (speed < SLOW_BYTES_PER_SECOND) {
      this.slowMs += elapsed;
      this.goodMs = 0;
    } else if (speed >= GOOD_BYTES_PER_SECOND) {
      this.goodMs += elapsed;
      this.slowMs = 0;
    }
    const next: LineState = {
      slow: this.state.slow ? this.goodMs < SLOW_TOLD_AFTER_MS : this.slowMs >= SLOW_TOLD_AFTER_MS,
      oneAtATime: this.state.oneAtATime ? this.goodMs < ONE_AT_A_TIME_AFTER_MS : this.slowMs >= ONE_AT_A_TIME_AFTER_MS,
    };
    if (next.slow === this.state.slow && next.oneAtATime === this.state.oneAtATime) return;
    this.state = next;
    this.onChange?.(next);
  }
}
