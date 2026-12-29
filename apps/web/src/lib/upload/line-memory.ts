/**
 * What the internet line did before, for the size of the next piece: how fast it was, and how long it
 * stays up between two breaks. Shared by all uploads of the page and kept in localStorage, so a page
 * opened again does not have to learn it by losing bytes.
 *
 * A server may keep nothing of a piece whose connection broke, so all of it is sent again. On a line that
 * breaks, a piece therefore takes at most a twelfth of the time the line stays up. The rule is the one of
 * the apps (AlUmmahNowCore crates/aun-upload/src/line.rs).
 */
import { PIECE_SECONDS, SLOW_BYTES_PER_SECOND } from './line';

const STORAGE_KEY = 'aun:upload-line';
export const PIECES_BETWEEN_BREAKS = 12;
/** How many of the last breaks tell how long the line stays up. */
const BREAKS_KEPT = 8;
/** Up for this long without a break: the line is steady, and the breaks before are forgotten. */
export const STEADY_AFTER_MS = PIECES_BETWEEN_BREAKS * PIECE_SECONDS * 1000;
/** Shorter than this the line was not up at all: without internet a request fails at once. */
const NOT_UP_MS = 250;
/** No sign of sending for longer than this: nothing was sent in between. */
const IDLE_MS = 120_000;
/** The next day it may be another line. */
const FORGOTTEN_AFTER_MS = 24 * 60 * 60 * 1000;
/** A piece on a slow line that took this many times as long as the ones before was sent twice. */
const SENT_TWICE = 1.25;
const WRITE_EVERY_MS = 5_000;

interface Remembered {
  /** Sending time before each of the last breaks, in ms */
  stretches: number[];
  /** Sending time since the last break */
  stretch: number;
  /** Bytes per second of the last pieces that arrived; null: not known */
  speed: number | null;
  at: number;
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function pageStorage(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

const isTime = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

function read(storage: StorageLike | null, now: number): Remembered {
  const nothing: Remembered = { stretches: [], stretch: 0, speed: null, at: now };
  try {
    const kept = JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null') as Partial<Remembered> | null;
    if (!kept || !isTime(kept.at) || Math.abs(now - kept.at) > FORGOTTEN_AFTER_MS) return nothing;
    return {
      stretches: Array.isArray(kept.stretches) ? kept.stretches.filter(isTime).slice(-BREAKS_KEPT) : [],
      stretch: isTime(kept.stretch) ? kept.stretch : 0,
      speed: isTime(kept.speed) && kept.speed > 0 ? kept.speed : null,
      at: kept.at,
    };
  } catch {
    return nothing;
  }
}

export class LineMemory {
  private readonly kept: Remembered;
  private lastSign: number | null = null;
  private written = 0;

  constructor(private readonly storage: StorageLike | null = pageStorage(), now = Date.now()) {
    this.kept = read(storage, now);
  }

  /** Bytes per second when it was last measured; null on a line nothing is known about. */
  speed(): number | null {
    return this.kept.speed;
  }

  /** How long one piece may take, in seconds: less than usual on a line that breaks. */
  pieceSeconds(): number {
    const { stretches, stretch } = this.kept;
    if (stretches.length === 0) return PIECE_SECONDS;
    const mean = stretches.reduce((sum, s) => sum + s, 0) / stretches.length;
    // Already up for longer than usual: the pieces grow with it
    return Math.min(PIECE_SECONDS, Math.max(mean, stretch) / 1000 / PIECES_BETWEEN_BREAKS);
  }

  /** Bytes are on their way at this moment (uploads that send together share the time). */
  sending(now: number): void {
    if (this.lastSign !== null && now > this.lastSign && now - this.lastSign < IDLE_MS) this.kept.stretch += now - this.lastSign;
    this.lastSign = now;
    if (this.kept.stretches.length > 0 && this.kept.stretch >= STEADY_AFTER_MS) this.kept.stretches = [];
  }

  /** A piece arrived. */
  arrived(bytesPerSecond: number, now: number): void {
    this.sending(now);
    this.kept.speed = bytesPerSecond;
    if (now - this.written >= WRITE_EVERY_MS) this.write(now);
  }

  /** The connection broke. `upUntil`: the last moment it was surely up. */
  broke(upUntil: number, now: number): void {
    if (this.lastSign !== null) this.sending(Math.max(upUntil, this.lastSign));
    this.lastSign = null;
    const { stretch } = this.kept;
    this.kept.stretch = 0;
    if (stretch < NOT_UP_MS) return;
    this.kept.stretches = [...this.kept.stretches, stretch].slice(-BREAKS_KEPT);
    this.write(now);
  }

  /**
   * A browser may send a request again by itself when its connection breaks, and tells the page nothing.
   * It shows only in the time: what the piece took beyond its usual time was the try that broke.
   */
  resentBy(startedAt: number, bytes: number, now: number): void {
    const { speed } = this.kept;
    if (!speed || speed >= SLOW_BYTES_PER_SECOND) return;
    const usual = (bytes * 1000) / speed;
    const beyond = now - startedAt - usual;
    if (now - startedAt < SENT_TWICE * usual || beyond < 1_000) return;
    this.kept.stretch = Math.max(0, this.kept.stretch - Math.max(0, (this.lastSign ?? startedAt) - startedAt));
    this.lastSign = startedAt;
    const brokeAt = Math.min(startedAt + beyond, now);
    this.broke(brokeAt, now);
    this.lastSign = brokeAt;
  }

  private write(now: number): void {
    this.written = now;
    this.kept.at = now;
    try {
      this.storage?.setItem(STORAGE_KEY, JSON.stringify(this.kept));
    } catch {
      // No room or no storage: the page still knows it
    }
  }
}

// tenant-safe: this browser's own internet line, the same whatever site it opens
let ofThisPage: LineMemory | undefined;
/** The memory all uploads of this page share. */
export function lineMemory(): LineMemory {
  ofThisPage ??= new LineMemory();
  return ofThisPage;
}
