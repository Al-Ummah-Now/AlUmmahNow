import { withinBudget } from '../first-data';

describe('withinBudget', () => {
  it('should return the value when it loads within the budget', async () => {
    await expect(withinBudget(async () => ({ ok: 1 }), 50)).resolves.toEqual({ ok: 1 });
  });

  it('should return undefined when the load fails', async () => {
    await expect(withinBudget(async () => { throw new Error('down'); }, 50)).resolves.toBeUndefined();
  });

  it('should return undefined when the load answers null', async () => {
    await expect(withinBudget(async () => null, 50)).resolves.toBeUndefined();
  });

  it('should return undefined when the load takes longer than the budget', async () => {
    jest.useFakeTimers();
    try {
      const pending = withinBudget(() => new Promise<string>((resolve) => setTimeout(() => resolve('late'), 5000)), 100);
      await jest.advanceTimersByTimeAsync(150);
      await expect(pending).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('should keep a load past the budget running, so its request is not cut off with the response', async () => {
    jest.useFakeTimers();
    try {
      const kept: Promise<unknown>[] = [];
      const pending = withinBudget(() => new Promise<string>((resolve) => setTimeout(() => resolve('late'), 5000)), 100, async (p) => void kept.push(p));
      await jest.advanceTimersByTimeAsync(150);
      await expect(pending).resolves.toBeUndefined();
      expect(kept).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(5000);
      await expect(kept[0]).resolves.toBe('late');
    } finally {
      jest.useRealTimers();
    }
  });

  it('should not keep anything when the load answers within the budget', async () => {
    const keep = jest.fn(async () => undefined);
    await expect(withinBudget(async () => 'fast', 50, keep)).resolves.toBe('fast');
    expect(keep).not.toHaveBeenCalled();
  });
});
