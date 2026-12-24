/**
 * Keeps miniflare's synchronous calls in step (D1, R2 and KV through the stack's control endpoints).
 *
 * miniflare runs such a call in a worker thread: it stores 0, posts the request, waits, then reads one reply. The
 * thread posts the reply, stores 1, then notifies. The wait also ends on the stored 1 alone, so the next call can store
 * 0 and be waiting before that notify arrives. The late notify ends its wait with no reply there yet, the call fails on
 * `message?.id === id`, and from then on every call reads the reply of the call before it: all databases answer
 * "D1 query failed" until the stack stops (miniflare 4.20260706.0). Local E2E run 51547655380 failed that way on
 * 2026-12-24. The late notify was not seen there: it is the only way in the code to a missing reply, as the reply is
 * always posted before the 1 is stored.
 *
 * A wait without a time limit now ends only once the value has changed. Call it before miniflare is used.
 */
type Wait = typeof Atomics.wait;

export function waitForChange(wait: Wait): Wait {
  return ((array: Int32Array, index: number, value: number, timeout?: number) => {
    if (timeout !== undefined) return wait(array, index, value, timeout);
    for (;;) {
      const ended = wait(array, index, value);
      if (ended !== 'ok' || Atomics.load(array, index) !== value) return ended;
    }
  }) as Wait;
}

export function keepSyncCallsInStep(): void {
  Atomics.wait = waitForChange(Atomics.wait);
}
