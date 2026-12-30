/**
 * The time left a person reads, on lines whose first answers take long: a whole upload on the test's clock.
 */
// The browser build (what the upload page ships), not the Node one jest resolves
jest.mock('tus-js-client', () => jest.requireActual('tus-js-client/lib.es5/browser/index.js'));

import type { UploadTimeLeft } from '@al-ummah/shared-types';
import type { HttpRequest, HttpResponse, HttpStack } from 'tus-js-client';
import { LineMemory } from '../line-memory';
import { ResilientUpload } from '../resilient-tus';

const TICK_MS = 250;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface LineOptions {
  /** Bytes a second */
  speed: number;
  /** Each of the first two pieces waits this much longer for its answer */
  slowStartMs: number;
  /** The connection is gone from this moment on, for this long */
  gone?: { at: number; ms: number };
}

class Line implements HttpStack {
  private offset = 0;
  private pieces = 0;
  private readonly began = Date.now();
  constructor(private readonly size: number, private readonly o: LineOptions) {}

  getName() {
    return 'line';
  }

  private isGone(): boolean {
    const at = Date.now() - this.began;
    return !!this.o.gone && at >= this.o.gone.at && at < this.o.gone.at + this.o.gone.ms;
  }

  createRequest(method: string, url: string): HttpRequest {
    const headers: Record<string, string> = {};
    let progress: (n: number) => void = () => undefined;
    const answer = (status: number, h: Record<string, string>): HttpResponse => ({ getStatus: () => status, getHeader: (k) => h[k], getBody: () => '', getUnderlyingObject: () => null });
    return {
      getMethod: () => method,
      getURL: () => url,
      setHeader: (k, v) => { headers[k] = v; },
      getHeader: (k) => headers[k],
      setProgressHandler: (fn) => { progress = fn; },
      abort: async () => undefined,
      getUnderlyingObject: () => null,
      send: async (body: unknown) => {
        if (this.isGone()) throw new Error('connection lost');
        if (method !== 'PATCH') {
          await wait(300);
          return method === 'POST' ? answer(201, { Location: `${url}/u1` }) : answer(200, { 'Upload-Offset': String(this.offset), 'Upload-Length': String(this.size) });
        }
        const { size } = body as Blob;
        const slow = this.pieces++ < 2 ? this.o.slowStartMs : 0;
        // The browser hands bytes on at once until the system's buffer is full
        for (let gone = 0; gone < size; gone += (this.o.speed * TICK_MS) / 1000) {
          progress(Math.min(size, gone + 128 * 1024));
          await wait(TICK_MS);
          if (this.isGone()) throw new Error('connection lost');
        }
        progress(size);
        await wait(300 + slow);
        this.offset += size;
        return answer(204, { 'Upload-Offset': String(this.offset) });
      },
    };
  }
}

/** Sends a file over the line; every text that showed, with the seconds that were really left then. */
async function send(mb: number, o: LineOptions, memory = new LineMemory(null)) {
  const file = new File([new Uint8Array(mb * 1_000_000)], 'talk.mp4', { type: 'video/mp4', lastModified: 1 });
  const told: { at: number; step: UploadTimeLeft | null }[] = [];
  const began = Date.now();
  let took = 0;
  const upload = new ResilientUpload({
    file, videoId: 'v1', endpoint: 'https://api.test/api/videos/tus', tusSessionId: 's1', memory,
    httpStack: new Line(file.size, o),
    urlStorage: { findAllUploads: async () => [], findUploadsByFingerprint: async () => [], removeUpload: async () => undefined, addUpload: async () => 'k' },
    getAuthorization: async () => 'Bearer t',
    reauthorise: async () => ({ kind: 'gone', message: 'no' }),
    onTimeLeft: (step) => told.push({ at: Date.now() - began, step }),
    onSuccess: () => { took = Date.now() - began; },
  });
  void upload.start();
  while (!took && Date.now() - began < 3_600_000) await jest.advanceTimersByTimeAsync(TICK_MS);
  expect(took).toBeGreaterThan(0);
  return told.map(({ at, step }) => ({ at: Math.round(at / 1000), text: step && `${step.count} ${step.unit}`, step, left: Math.round((took - at) / 1000) }));
}

const SECONDS = { soon: 60, minutes: 60, hours: 3600, days: 86_400 };
type Told = Awaited<ReturnType<typeof send>>;
/** The texts that were off by more than a quarter, or by more than a minute when little was left. */
const wrong = (told: Told) => told.filter(({ step, left }) => step && (step.unit === 'soon' ? left > 90 : Math.abs(step.count * SECONDS[step.unit] - left) > Math.max(60, left / 4)));

describe('time left on a whole upload', () => {
  beforeEach(() => { jest.useFakeTimers({ now: 1_800_000_000_000 }); });
  afterEach(() => { jest.useRealTimers(); });

  it.each([
    [0, 200_000, 60],
    [3_000, 200_000, 60],
    [8_000, 200_000, 60],
    [20_000, 200_000, 60],
    [8_000, 200_000, 5],
    [8_000, 50_000, 3],
    [8_000, 1_000_000, 100],
  ])('first answers %i ms late, %i bytes a second, %i MB: every text is about right', async (slowStartMs, speed, mb) => {
    const told = await send(mb, { speed, slowStartMs });
    if (process.env.SHOW_TOLD) process.stderr.write(`${slowStartMs} ${speed} ${mb}: ${told.map((t) => `${t.at}s "${t.text}" (${t.left}s)`).join(', ')}\n`);
    expect(told.some((t) => t.step)).toBe(true);
    expect(wrong(told)).toEqual([]);
    // Calm: it only counts down
    expect(told.length).toBeLessThanOrEqual(10);
  }, 20_000);

  it('a minute without a connection does not count as slow sending', async () => {
    const told = await send(60, { speed: 200_000, slowStartMs: 0, gone: { at: 100_000, ms: 60_000 } });
    if (process.env.SHOW_TOLD) process.stderr.write(`break: ${told.map((t) => `${t.at}s "${t.text}" (${t.left}s)`).join(', ')}\n`);
    expect(told.some((t) => t.at > 160 && t.step)).toBe(true);
    expect(wrong(told.filter((t) => t.at > 160))).toEqual([]);
  }, 20_000);

  it('a line that is known to be good is told after five seconds, as before', async () => {
    const memory = new LineMemory(null);
    memory.arrived(1_000_000, Date.now());
    const told = await send(100, { speed: 1_000_000, slowStartMs: 0 }, memory);
    expect(told[0].at).toBeLessThanOrEqual(7);
    expect(wrong(told)).toEqual([]);
  }, 20_000);
});
