/**
 * One writer at a time for the stack's shared provider settings (media-providers.ts).
 *
 * The settings are one object (global_settings/ops/media-delivery.json) and PUT /internal/media/providers
 * replaces all of it, so a spec that adds its channel override must read, change and write it back.
 * Two Playwright workers doing that at once lose one override: both read, both write, and the later write
 * drops the other's channel (Local E2E run 49757207342: GET, GET, PUT, PUT, then an "R2-only" upload went
 * to Bunny under the default ingest). Workers are separate processes on one machine, so the lock is a
 * directory: mkdir is atomic, and the one that creates it holds the lock.
 *
 * No Playwright imports: scripts/qa/__tests__/settings-lock.test.ts loads this with plain Node.
 */
import * as fs from 'node:fs';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export type LockOptions = {
  /** A lock older than this was left by a worker that died holding it */
  staleMs?: number;
  /** Give up waiting after this long */
  timeoutMs?: number;
  pollMs?: number;
};

export async function withFileLock<T>(lockDir: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  const { staleMs = 60_000, timeoutMs = 120_000, pollMs = 25 } = options;
  const started = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let age = 0;
      try {
        age = Date.now() - fs.statSync(lockDir).mtimeMs;
      } catch {
        continue; // released between mkdir and stat
      }
      if (age > staleMs) {
        fs.rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${lockDir}`);
      await sleep(pollMs + Math.floor(Math.random() * pollMs));
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

/** Read, change and write a shared value with no other writer of the same lock in between. */
export async function lockedUpdate<S>(lockDir: string, store: { read: () => Promise<S>; write: (next: S) => Promise<void> }, change: (current: S) => S, options?: LockOptions): Promise<S> {
  return withFileLock(lockDir, async () => {
    const next = change(await store.read());
    await store.write(next);
    return next;
  }, options);
}
