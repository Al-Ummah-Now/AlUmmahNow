import { EN_TRANSLATIONS as en, AR_TRANSLATIONS as ar } from '@al-ummah/shared-types';
import { firstPieceBytes, lastAnswerLimitMs, limitsForFile, nextPieceBytes, PIECE_SECONDS, pieceBytesAfterBreak, pieceLimits, questionSilenceLimitMs, silenceLimitMs, SMALLEST_PIECE_BYTES, SpeedMeter, UploadLine } from '../line';
import { retryWaitMs, RETRY_WAITS_MS } from '../network-wake';
import { TimeLeft, timeLeftStep, timeLeftText } from '../time-left';

const MB = 1024 * 1024;

describe('piece size', () => {
  const limits = pieceLimits(50 * MB);
  it('is at most ten seconds of sending, and the largest one on a good line', () => {
    expect(nextPieceBytes(50 * MB, 5 * MB, PIECE_SECONDS, limits)).toBe(50 * MB);
    expect(nextPieceBytes(50 * MB, 100_000, PIECE_SECONDS, limits)).toBe(1_000_000);
  });
  it('is shorter on a line that breaks, down to the smallest one', () => {
    expect(nextPieceBytes(50 * MB, MB, 5, limits)).toBe(5 * MB);
    expect(nextPieceBytes(MB, 16_000, 2, limits)).toBe(SMALLEST_PIECE_BYTES);
  });
  it('grows step by step when the line gets better', () => {
    expect(nextPieceBytes(SMALLEST_PIECE_BYTES, 200_000, PIECE_SECONDS, limits)).toBe(4 * SMALLEST_PIECE_BYTES);
    // A fast line is not held back by steps
    expect(nextPieceBytes(SMALLEST_PIECE_BYTES, 10 * MB, PIECE_SECONDS, limits)).toBe(50 * MB);
  });
  it('halves after a break, or fits what the line carries when that is less', () => {
    expect(pieceBytesAfterBreak(50 * MB, null, 5, limits)).toBe(25 * MB);
    expect(pieceBytesAfterBreak(50 * MB, 100_000, 5, limits)).toBe(500_000);
    expect(pieceBytesAfterBreak(SMALLEST_PIECE_BYTES, 100, 1, limits)).toBe(SMALLEST_PIECE_BYTES);
  });
  it('an unknown line is measured with one small piece, a known one starts with what it can do', () => {
    expect(firstPieceBytes(null, PIECE_SECONDS, limits)).toBe(SMALLEST_PIECE_BYTES);
    expect(firstPieceBytes(5 * MB, PIECE_SECONDS, limits)).toBe(50 * MB);
    expect(firstPieceBytes(16_000, 2, limits)).toBe(SMALLEST_PIECE_BYTES);
  });
  it('stays within what the server names', () => {
    expect(pieceLimits(50 * MB, { minChunkSize: 128 * 1024 })).toEqual({ min: 128 * 1024, max: 50 * MB });
    expect(pieceLimits(50 * MB)).toEqual({ min: SMALLEST_PIECE_BYTES, max: 50 * MB });
    expect(pieceLimits(1024)).toEqual({ min: 1024, max: 1024 });
  });
  it('on a slow line a piece is at most a sixteenth of the file, on a good line nothing changes', () => {
    const limits = { min: 64 * 1024, max: 50 * MB };
    expect(limitsForFile(limits, 16 * MB, 100_000)).toEqual({ min: 64 * 1024, max: MB });
    expect(limitsForFile(limits, 100_000, 100_000)).toEqual({ min: 64 * 1024, max: 64 * 1024 });
    expect(limitsForFile(limits, 16 * MB, 300_000)).toBe(limits);
    expect(limitsForFile(limits, 16 * MB, null)).toBe(limits);
  });

  it('the question where the upload is waits shortly, also over the page\'s other dead connections, and longer after them', () => {
    expect([0, 1, 5, 6].map(questionSilenceLimitMs)).toEqual([10_000, 10_000, 10_000, 10_000]);
    expect(questionSilenceLimitMs(8)).toBe(40_000);
    expect(questionSilenceLimitMs(50)).toBe(300_000);
  });

  it('silence is waited for longer than the piece needs', () => {
    expect(silenceLimitMs(256 * 1024, 8_000)).toBeGreaterThan((256 * 1024 / 8_000) * 1000);
    expect(silenceLimitMs(MB, 10 * MB)).toBe(45_000);
    expect(silenceLimitMs(MB, 10 * MB, 2)).toBe(180_000);
    expect(silenceLimitMs(50 * MB, 1_000, 3)).toBe(300_000);
    // The answer to the whole file may take longer than silence usually lasts; a slow line keeps its limit
    expect(lastAnswerLimitMs(45_000, 5 * MB)).toBe(180_000);
    expect(lastAnswerLimitMs(300_000, 5 * MB)).toBe(300_000);
    expect(lastAnswerLimitMs(45_000, 16_000)).toBe(45_000);
    expect(lastAnswerLimitMs(98_000, null)).toBe(98_000);
  });
});

describe('retry waits', () => {
  it('begin at once, grow to five minutes, and never end', () => {
    expect(retryWaitMs(0, () => 0.5)).toBe(0);
    expect(retryWaitMs(3, () => 0.5)).toBe(10_000);
    expect(retryWaitMs(5000, () => 0.5)).toBe(300_000);
    // Without any connection the line is tried often: it may be up only for a minute
    expect(retryWaitMs(5000, () => 0.5, true)).toBe(20_000);
    RETRY_WAITS_MS.forEach((wait, i) => expect(wait).toBeGreaterThanOrEqual(RETRY_WAITS_MS[Math.max(0, i - 1)]));
  });
});

/** Sends at `speed` for `seconds`, a sample and a tick each second. */
function send(line: UploadLine, from: number, seconds: number, speed: number): number {
  for (let i = 1; i <= seconds; i++) {
    line.sent(speed, from + i * 1000);
    line.tick(from + i * 1000, true);
  }
  return from + seconds * 1000;
}

describe('UploadLine', () => {
  it('a line known to be slow sends one video at a time from the start', () => {
    expect(new UploadLine(undefined, 16_000).current()).toEqual({ slow: false, oneAtATime: true });
    expect(new UploadLine(undefined, 5 * MB).current().oneAtATime).toBe(false);
    expect(new UploadLine().current().oneAtATime).toBe(false);
  });

  it('says slow after about a minute of slow sending, and stops after about a minute of a good line', () => {
    const line = new UploadLine();
    let now = send(line, 0, 55, 15_000);
    expect(line.current()).toEqual({ slow: false, oneAtATime: true });
    now = send(line, now, 15, 15_000);
    expect(line.current().slow).toBe(true);
    now = send(line, now, 50, 2_000_000);
    expect(line.current().slow).toBe(true);
    send(line, now, 50, 2_000_000);
    expect(line.current()).toEqual({ slow: false, oneAtATime: false });
  });
  it('a good line is never slow, and waiting for internet does not count', () => {
    const line = new UploadLine();
    const now = send(line, 0, 300, 1_000_000);
    expect(line.current()).toEqual({ slow: false, oneAtATime: false });
    for (let i = 1; i <= 300; i++) line.tick(now + i * 1000, false);
    expect(line.current().slow).toBe(false);
  });
  it('a speed between slow and good changes nothing', () => {
    const line = new UploadLine();
    const now = send(line, 0, 80, 100_000);
    send(line, now, 300, 300_000);
    expect(line.current().slow).toBe(true);
  });
});

describe('SpeedMeter', () => {
  it('is not known at first, then follows the last half minute', () => {
    const meter = new SpeedMeter();
    meter.add(1000, 0);
    expect(meter.speed(1000)).toBeNull();
    for (let i = 1; i <= 60; i++) meter.add(10_000, i * 1000);
    expect(meter.speed(60_000)).toBeCloseTo(10_000, -3);
  });
});

describe('time left', () => {
  it('has the approved steps and words', () => {
    const say = (seconds: number, lang: 'en' | 'ar') => timeLeftText(lang === 'ar' ? ar : en, lang, timeLeftStep(seconds));
    const M = 60, H = 3600, D = 86400;
    expect([30, M, 2 * M, 4 * M, 12 * M, H, 2 * H, 3 * H, 14 * H, D, 2 * D, 3 * D].map((s) => say(s, 'en'))).toEqual([
      'less than a minute left', 'about 1 minute left', 'about 2 minutes left', 'about 4 minutes left', 'about 12 minutes left', 'about 1 hour left',
      'about 2 hours left', 'about 3 hours left', 'about 14 hours left', 'about 1 day left', 'about 2 days left', 'about 3 days left',
    ]);
    expect([30, M, 2 * M, 4 * M, 12 * M, H, 2 * H, 3 * H, 14 * H, D, 2 * D, 3 * D].map((s) => say(s, 'ar'))).toEqual([
      'بقي أقل من دقيقة', 'بقي نحو دقيقة', 'بقي نحو دقيقتين', 'بقي نحو ٤ دقائق', 'بقي نحو ١٢ دقيقة', 'بقي نحو ساعة',
      'بقي نحو ساعتين', 'بقي نحو ٣ ساعات', 'بقي نحو ١٤ ساعة', 'بقي نحو يوم', 'بقي نحو يومين', 'بقي نحو ٣ أيام',
    ]);
  });

  it('is left out until it is known, and stays calm on a line that jumps', () => {
    const left = new TimeLeft();
    const total = 100_000_000;
    let position = 0;
    const shown: string[] = [];
    expect(left.update(0, total, 1000)).toBeNull();
    for (let i = 2; i <= 600; i++) {
      position += i % 2 ? 5_000 : 45_000; // 25 kB/s on average
      const step = left.update(position, total, i * 1000);
      const text = step && `${step.count} ${step.unit}`;
      if (text && shown[shown.length - 1] !== text) shown.push(text);
    }
    expect(shown[shown.length - 1]).toBe('57 minutes');
    expect(shown.length).toBeLessThanOrEqual(10);
  });

  it('is measured anew after a long time without internet', () => {
    const left = new TimeLeft();
    for (let i = 0; i <= 20; i++) left.update(i * 1000, 1_000_000, 1000 + i * 1000);
    expect(left.update(21_000, 1_000_000, 500_000)).toBeNull();
  });
});
