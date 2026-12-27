/**
 * Asks again for a script or style file of the page that did not arrive.
 *
 * webpack asks once: one dropped request fails the import for good, React shows the error screen for the part
 * of the page that needed it, and the version-skew recovery (lib/version-skew) reloads the page, although the
 * file is there. Two more tries, a moment apart, come first. A file that is really gone (an old page after a
 * deploy) still fails, and the recovery takes over then.
 */

/** Waits before each further try. Short: a page older than the deployed build waits this long for its reload. */
export const RETRY_DELAYS_MS = [400, 1200];

/** The part of webpack's runtime this needs: `e(chunkId)` loads a chunk, and may be called again after a failure. */
export interface ChunkRuntime {
  e?: (...args: unknown[]) => Promise<unknown>;
}

// tenant-safe: marks the browser's own webpack runtime as already patched; holds nothing of any brand
const patched = new WeakSet<ChunkRuntime>();

export function installChunkRetry(
  runtime: ChunkRuntime,
  { delays = RETRY_DELAYS_MS, schedule = (fn, ms) => void setTimeout(fn, ms) }: { delays?: number[]; schedule?: (fn: () => void, ms: number) => void } = {},
): void {
  const load = runtime.e;
  if (typeof load !== 'function' || patched.has(runtime)) return;
  patched.add(runtime);
  const attempt = (args: unknown[], tries: number): Promise<unknown> => {
    const loading = load.apply(runtime, args);
    if (tries >= delays.length) return loading;
    return loading.catch(() => new Promise<void>((resolve) => schedule(resolve, delays[tries])).then(() => attempt(args, tries + 1)));
  };
  runtime.e = (...args) => attempt(args, 0);
}
