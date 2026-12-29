import { PIECE_SECONDS } from '../line';
import { LineMemory, PIECES_BETWEEN_BREAKS, STEADY_AFTER_MS } from '../line-memory';

const storage = () => {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value) };
};

/** Sends for `seconds`, a sign each second. */
function send(memory: LineMemory, from: number, seconds: number): number {
  for (let i = 0; i <= seconds; i++) memory.sending(from + i * 1000);
  return from + seconds * 1000;
}

describe('LineMemory', () => {
  it('a line that does not break gets the usual pieces', () => {
    const memory = new LineMemory(null, 0);
    send(memory, 0, 1000);
    expect(memory.pieceSeconds()).toBe(PIECE_SECONDS);
  });

  it('a piece may take a twelfth of the time between breaks', () => {
    const memory = new LineMemory(null, 0);
    let now = send(memory, 0, 40);
    memory.broke(now, now);
    now = send(memory, now + 60_000, 80); // the minute without internet does not count
    memory.broke(now, now);
    expect(memory.pieceSeconds()).toBeCloseTo(60 / PIECES_BETWEEN_BREAKS);
  });

  it('tries without internet are no breaks', () => {
    const memory = new LineMemory(null, 0);
    const now = send(memory, 0, 48);
    memory.broke(now, now);
    for (let i = 1; i <= 20; i++) {
      memory.sending(now + i * 10_000);
      memory.broke(now + i * 10_000 + 20, now + i * 10_000 + 20);
    }
    expect(memory.pieceSeconds()).toBeCloseTo(4, 0);
  });

  it('grows with a line that stays up, and forgets the breaks once it is steady', () => {
    const memory = new LineMemory(null, 0);
    let now = send(memory, 0, 24);
    memory.broke(now, now);
    expect(memory.pieceSeconds()).toBeCloseTo(2);
    now = send(memory, now, 60);
    expect(memory.pieceSeconds()).toBeCloseTo(5);
    send(memory, now, STEADY_AFTER_MS / 1000 - 60);
    expect(memory.pieceSeconds()).toBe(PIECE_SECONDS);
  });

  it('notices a piece the browser sent again by itself, on a slow line only', () => {
    const slow = new LineMemory(null, 0);
    let now = send(slow, 0, 20);
    slow.arrived(100_000, now);
    // One million bytes need ten seconds; these took sixteen: the first try broke after six
    slow.sending(now);
    slow.sending(now + 3_000);
    slow.resentBy(now, 1_000_000, now + 16_000);
    expect(slow.pieceSeconds()).toBeCloseTo(26 / PIECES_BETWEEN_BREAKS);

    const good = new LineMemory(null, 0);
    now = send(good, 0, 20);
    good.arrived(5_000_000, now);
    good.resentBy(now, 50_000_000, now + 30_000);
    expect(good.pieceSeconds()).toBe(PIECE_SECONDS);
  });

  it('is kept when the page is closed, and for a day', () => {
    const kept = storage();
    const memory = new LineMemory(kept, 0);
    const now = send(memory, 0, 36);
    memory.arrived(16_000, now);
    memory.broke(now, now);
    const again = new LineMemory(kept, now + 60_000);
    expect(again.pieceSeconds()).toBeCloseTo(3);
    expect(again.speed()).toBe(16_000);
    expect(new LineMemory(kept, now + 25 * 3_600_000).speed()).toBeNull();
  });

  it('is not misled by a broken or missing store', () => {
    expect(new LineMemory({ getItem: () => '{"stretches":"x","speed":-1,"at":0}', setItem: () => undefined }, 0).pieceSeconds()).toBe(PIECE_SECONDS);
    expect(new LineMemory({ getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } }, 0).speed()).toBeNull();
  });
});
