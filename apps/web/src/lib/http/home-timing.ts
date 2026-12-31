/**
 * TEMPORARY, QA only: when each answer Home waits for arrives in the website's Worker, and when rendering starts
 * and ends (docs/operations/page-speed.md). One `[HomeTiming]` log line for a load of /en by the page-speed probe,
 * nothing for anybody else: names of the reads and milliseconds since the request came in, no address, header or id.
 *
 * worker.ts and the pages are two bundles, so what they share is on globalThis.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

interface Load {
  startedAt: number;
  marks: Record<string, number>;
  /** The longest time between two ticks of a 20 ms timer, and when it ended: the isolate did not get its turn */
  stall?: { ms: number; at: number };
}

const PROBE = 'page-speed-probe';
const TICK_MS = 20;
const STORE = Symbol.for('aun.home-timing');
type Shared = { [STORE]?: AsyncLocalStorage<Load> };

/** The reads of Home by their address; any other call is left out. */
const READS: Array<[RegExp, string]> = [
  [/\/api\/discovery\/featured$/, 'featured'],
  [/\/api\/discovery\/home$/, 'rails'],
  [/\/api\/videos$/, 'videos'],
  [/\/api\/categories$/, 'categories'],
  [/\/api\/live-streams$/, 'onAir'],
];

// tenant-safe: whether the fetch below is in place
let installed = false;
// tenant-safe: counts the probe's loads in this isolate
let loads = 0;

/** Notes that `name` happened now (its first time only); nothing outside a timed load. */
export function markHome(name: string): void {
  const load = (globalThis as Shared)[STORE]?.getStore();
  if (load) load.marks[name] ??= Date.now() - load.startedAt;
}

/** `read`, with the moment its value was ready. */
export function timedRead<T>(name: string, read: () => Promise<T>): () => Promise<T> {
  return async () => {
    try {
      return await read();
    } finally {
      markHome(`${name}.ready`);
    }
  };
}

/** Innermost, before Next's own: when a read is asked for and when the start of its answer is there. */
function install(): void {
  if (installed) return;
  installed = true;
  const original = globalThis.fetch;
  globalThis.fetch = async function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (!(globalThis as Shared)[STORE]?.getStore()) return original.call(this, input, init);
    const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).pathname;
    const name = READS.find(([address]) => address.test(path))?.[1];
    if (!name) return original.call(this, input, init);
    markHome(`${name}.asked`);
    const response = await original.call(this, input, init);
    markHome(`${name}.answer`);
    return response;
  } as typeof fetch;
}

export async function withHomeTiming(request: Request, env: unknown, run: () => Promise<Response>): Promise<Response> {
  if ((env as { NEXTJS_ENV?: string } | null)?.NEXTJS_ENV !== 'qa') return run();
  if (request.headers.get('user-agent') !== PROBE || new URL(request.url).pathname !== '/en') return run();
  install();
  const store = ((globalThis as Shared)[STORE] ??= new AsyncLocalStorage<Load>());
  const load: Load = { startedAt: Date.now(), marks: {} };
  // In every second load only: the timer itself could keep the isolate awake
  let timer: ReturnType<typeof setInterval> | undefined;
  if (loads++ % 2 === 0) {
    load.stall = { ms: 0, at: 0 };
    let last = load.startedAt;
    timer = setInterval(() => {
      const now = Date.now();
      if (now - last > load.stall!.ms) load.stall = { ms: now - last, at: now - load.startedAt };
      last = now;
    }, TICK_MS);
  }
  const mark = (name: string) => { load.marks[name] ??= Date.now() - load.startedAt; };
  const end = () => {
    if (timer) clearInterval(timer);
    // Not the logger: QA keeps no info lines, and a warning would reach the Errors page
    // eslint-disable-next-line no-console
    console.log('[HomeTiming]', JSON.stringify({ at: load.startedAt, load: loads, ...(load.stall ? { stall: load.stall } : {}), marks: load.marks }));
  };
  try {
    const response = await store.run(load, run);
    mark('response');
    if (!response.body) {
      end();
      return response;
    }
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        mark('firstByte');
        controller.enqueue(chunk);
      },
      flush() {
        mark('lastByte');
        end();
      },
    }));
    return new Response(body, response);
  } catch (error) {
    end();
    throw error;
  }
}
