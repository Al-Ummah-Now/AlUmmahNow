/**
 * Retry/resume decisions for TUS uploads, and a full upload against a fake
 * TUS proxy that fails the way production did (v2026.11.09.5: 500 on PATCH,
 * then 500 on HEAD, and the client restarted every file from byte 0).
 */
// The browser build (what the upload page ships), not the Node one jest resolves
jest.mock('tus-js-client', () => jest.requireActual('tus-js-client/lib.es5/browser/index.js'));

import type { HttpRequest, HttpResponse, HttpStack, UrlStorage, PreviousUpload } from 'tus-js-client';
import {
  ResilientHttpStack,
  HEAD_GONE_CONFIRMATIONS,
  ResilientUpload,
  UploadStopped,
  classifyTusFailure,
  reportUploadFailure,
  requestUploadResume,
  shouldMaskHeadStatus,
  uploadFingerprint,
  type ReauthoriseResult,
} from '../resilient-tus';
import { LineMemory } from '../line-memory';
import { waitForRetry } from '../network-wake';

describe('classifyTusFailure', () => {
  it.each([
    [undefined, 'retry'],
    [0, 'retry'],
    [500, 'retry'],
    [502, 'retry'],
    [503, 'retry'],
    [408, 'retry'],
    [409, 'retry'],
    [423, 'retry'],
    [429, 'retry'],
    [401, 'refresh-auth'],
    [404, 'reauthorise'],
    [410, 'reauthorise'],
    [400, 'fatal'],
    [403, 'fatal'],
    [413, 'fatal'],
    [415, 'fatal'],
  ])('status %p -> %s', (status, action) => {
    expect(classifyTusFailure(status as number | undefined)).toBe(action);
  });
});

describe('shouldMaskHeadStatus', () => {
  it('turns transient HEAD failures into 423 so tus-js-client never creates a new upload for them', () => {
    for (const status of [0, 500, 502, 503, 504, 520, 408, 429, 401]) expect(shouldMaskHeadStatus('HEAD', status)).toBe(true);
  });
  it('leaves "gone", success and every non-HEAD request alone', () => {
    for (const status of [200, 404, 410, 403]) expect(shouldMaskHeadStatus('HEAD', status)).toBe(false);
    for (const status of [500, 503, 0]) expect(shouldMaskHeadStatus('PATCH', status)).toBe(false);
  });
});

describe('uploadFingerprint', () => {
  it('is per video, so the same file uploaded as two videos never shares an upload URL', () => {
    const f = { name: 'a.mp4', size: 10, lastModified: 1 };
    expect(uploadFingerprint(f, 'v1')).not.toBe(uploadFingerprint(f, 'v2'));
  });
});

describe('requestUploadResume', () => {
  const respond = (status: number, body: unknown) =>
    jest.fn(async () => ({ ok: status < 300, status, json: async () => body }) as unknown as Response);

  it('grants a new session (and the earlier upload) for an unfinished video', async () => {
    const f = respond(200, { success: true, result: { tusSessionId: 's2', tusUploadId: 'k.v1' } });
    await expect(requestUploadResume('https://api.test/', 'v1', { Authorization: 'Bearer t' }, f as unknown as typeof fetch))
      .resolves.toEqual({ kind: 'grant', tusSessionId: 's2', tusUploadId: 'k.v1' });
    expect(f).toHaveBeenCalledWith('https://api.test/api/videos/upload/resume/v1', expect.objectContaining({ headers: { Authorization: 'Bearer t' } }));
  });
  it('reports a finished upload as completed, a deleted one as gone, and throws on transient errors', async () => {
    await expect(requestUploadResume('a', 'v', {}, respond(409, { completed: true }) as unknown as typeof fetch)).resolves.toEqual({ kind: 'completed' });
    await expect(requestUploadResume('a', 'v', {}, respond(404, { error: 'Video not found' }) as unknown as typeof fetch)).resolves.toEqual({ kind: 'gone', message: 'Video not found' });
    await expect(requestUploadResume('a', 'v', {}, respond(503, {}) as unknown as typeof fetch)).rejects.toThrow('503');
  });
});

// ---------------------------------------------------------------------------
// A fake TUS proxy (HttpStack) with scripted failures
// ---------------------------------------------------------------------------

type Failure = { method: string; status?: number; network?: boolean; silent?: boolean };

class FakeTusServer implements HttpStack {
  uploads = new Map<string, { offset: number; size: number; videoId: string }>();
  sessions = new Map<string, string>(); // tusSessionId -> videoId
  failures: Failure[] = [];
  log: Array<{ method: string; url: string; status: number; offset?: number; auth?: string }> = [];
  /** The next PATCH breaks after this many bytes */
  cutAfter: number | null = null;
  private n = 0;

  constructor(readonly endpoint: string) {}

  getName() {
    return 'fake';
  }

  fail(...failures: Failure[]) {
    this.failures.push(...failures);
  }

  createRequest(method: string, url: string): HttpRequest {
    const headers: Record<string, string> = {};
    let progress: (n: number) => void = () => undefined;
    const response = (status: number, h: Record<string, string> = {}): HttpResponse => ({
      getStatus: () => status,
      getHeader: (k: string) => h[k],
      getBody: () => '',
      getUnderlyingObject: () => null,
    });
    return {
      getMethod: () => method,
      getURL: () => url,
      setHeader: (k, v) => {
        headers[k] = v;
      },
      getHeader: (k) => headers[k],
      setProgressHandler: (fn) => {
        progress = fn;
      },
      abort: async () => undefined,
      getUnderlyingObject: () => null,
      send: async (body: unknown) => {
        await Promise.resolve();
        const i = this.failures.findIndex((f) => f.method === method);
        if (i >= 0) {
          const [f] = this.failures.splice(i, 1);
          this.log.push({ method, url, status: f.network || f.silent ? 0 : f.status!, auth: headers.Authorization });
          // A dead connection: no answer and no error, ever
          if (f.silent) return new Promise<HttpResponse>(() => undefined);
          if (f.network) throw new Error('network down');
          return response(f.status!);
        }
        const auth = headers.Authorization;
        if (method === 'POST') {
          const meta = Object.fromEntries((headers['Upload-Metadata'] || '').split(',').map((p) => {
            const [k, v] = p.split(' ');
            return [k, v ? atob(v) : ''];
          }));
          const videoId = this.sessions.get(meta.tusSessionId);
          if (!videoId) {
            this.log.push({ method, url, status: 404, auth });
            return response(404);
          }
          const id = `u${++this.n}.${videoId}`;
          this.uploads.set(id, { offset: 0, size: Number(headers['Upload-Length']), videoId });
          this.log.push({ method, url, status: 201, auth });
          return response(201, { Location: `${this.endpoint}/${id}` });
        }
        const id = url.split('/').pop()!;
        const up = this.uploads.get(id);
        if (!up) {
          this.log.push({ method, url, status: 404, auth });
          return response(404);
        }
        if (method === 'HEAD') {
          this.log.push({ method, url, status: 200, offset: up.offset, auth });
          return response(200, { 'Upload-Offset': String(up.offset), 'Upload-Length': String(up.size) });
        }
        if (method === 'PATCH') {
          const at = Number(headers['Upload-Offset']);
          if (at !== up.offset) {
            this.log.push({ method, url, status: 409, offset: at, auth });
            return response(409);
          }
          const size = (body as Blob).size ?? (body as Uint8Array).length;
          progress(size);
          if (this.cutAfter !== null) {
            // The line breaks inside the piece: what arrived is kept, the answer never comes
            up.offset += Math.min(size, this.cutAfter);
            this.cutAfter = null;
            this.log.push({ method, url, status: 0, offset: at, auth });
            throw new Error('connection lost');
          }
          up.offset += size;
          this.log.push({ method, url, status: 204, offset: at, auth });
          return response(204, { 'Upload-Offset': String(up.offset) });
        }
        return response(405);
      },
    };
  }
}

class MemoryUrlStorage implements UrlStorage {
  entries = new Map<string, PreviousUpload & { fingerprint: string }>();
  private n = 0;
  async findAllUploads() {
    return [...this.entries.values()];
  }
  async findUploadsByFingerprint(fingerprint: string) {
    return [...this.entries.values()].filter((e) => e.fingerprint === fingerprint);
  }
  async removeUpload(key: string) {
    this.entries.delete(key);
  }
  async addUpload(fingerprint: string, upload: PreviousUpload) {
    const key = `k${++this.n}`;
    this.entries.set(key, { ...upload, fingerprint, urlStorageKey: key });
    return key;
  }
}

const ENDPOINT = 'https://api.test/api/videos/tus';
const CHUNK = 1024;
const fileOf = (chunks: number) => new File([new Uint8Array(chunks * CHUNK)], 'talk.mp4', { type: 'video/mp4', lastModified: 1 });

function run(opts: {
  server: FakeTusServer;
  storage?: MemoryUrlStorage;
  file?: File;
  reauthorise?: (videoId: string) => Promise<ReauthoriseResult>;
  getAuthorization?: (force: boolean) => Promise<string | null>;
  tusSessionId?: string;
  uploadUrl?: string;
  fileHash?: string;
  reportFailure?: (videoId: string, reason: string) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  silenceMs?: number;
  memory?: LineMemory;
}) {
  const progress: number[] = [];
  const reconnecting: boolean[] = [];
  const states: string[] = [];
  const goingOn: number[] = [];
  const saved: number[] = [];
  let resolve!: (r: { ok: boolean; error?: Error }) => void;
  const done = new Promise<{ ok: boolean; error?: Error }>((r) => {
    resolve = r;
  });
  const upload = new ResilientUpload({
    file: opts.file ?? fileOf(6),
    endpoint: ENDPOINT,
    videoId: 'v1',
    tusSessionId: opts.tusSessionId ?? 's1',
    uploadUrl: opts.uploadUrl,
    fileHash: opts.fileHash,
    chunkSize: CHUNK,
    httpStack: opts.server,
    urlStorage: opts.storage ?? new MemoryUrlStorage(),
    sleep: opts.sleep ?? (async () => undefined),
    silenceMs: opts.silenceMs,
    memory: opts.memory,
    getAuthorization: opts.getAuthorization ?? (async () => 'Bearer t'),
    reauthorise: opts.reauthorise ?? (async () => ({ kind: 'gone', message: 'no' })),
    reportFailure: opts.reportFailure,
    onProgress: (b) => progress.push(b),
    onReconnecting: (r) => reconnecting.push(r),
    onState: (state) => states.push(state),
    onGoingOn: (bytes) => goingOn.push(bytes),
    onSaved: (bytes) => saved.push(bytes),
    onSuccess: () => resolve({ ok: true }),
    onError: (error) => resolve({ ok: false, error }),
  });
  return { upload, done, progress, reconnecting, states, goingOn, saved };
}

const posts = (s: FakeTusServer) => s.log.filter((l) => l.method === 'POST' && l.status === 201).length;
const patchOffsets = (s: FakeTusServer) => s.log.filter((l) => l.method === 'PATCH' && l.status === 204).map((l) => l.offset!);
const nonDecreasing = (xs: number[]) => xs.every((x, i) => i === 0 || x >= xs[i - 1]);

describe('ResilientHttpStack', () => {
  it('a HEAD 500 reaches tus as 423; a PATCH 500 stays 500; a 401 is reported', async () => {
    const server = new FakeTusServer(ENDPOINT);
    const onUnauthorized = jest.fn();
    const stack = new ResilientHttpStack(server, onUnauthorized);
    server.fail({ method: 'HEAD', status: 500 }, { method: 'PATCH', status: 500 }, { method: 'HEAD', status: 401 });
    expect((await stack.createRequest('HEAD', `${ENDPOINT}/x`).send(null)).getStatus()).toBe(423);
    expect((await stack.createRequest('PATCH', `${ENDPOINT}/x`).send(null)).getStatus()).toBe(500);
    expect((await stack.createRequest('HEAD', `${ENDPOINT}/x`).send(null)).getStatus()).toBe(423);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('a HEAD 404/410 is asked again HEAD_GONE_CONFIRMATIONS times (as 423) before it counts, and is reported then', async () => {
    const server = new FakeTusServer(ENDPOINT);
    const lost = jest.fn();
    const stack = new ResilientHttpStack(server, undefined, lost);
    const url = `${ENDPOINT}/gone.v1`;
    const statuses: number[] = [];
    for (let i = 0; i <= HEAD_GONE_CONFIRMATIONS; i++) statuses.push((await stack.createRequest('HEAD', url).send(null)).getStatus());
    expect(statuses).toEqual([...Array(HEAD_GONE_CONFIRMATIONS).fill(423), 404]);
    expect(lost).toHaveBeenCalledWith(url, 404);
    // A PATCH 404 is never masked (the session is re-authorised instead)
    expect((await stack.createRequest('PATCH', url).send(null)).getStatus()).toBe(404);
  });
});

describe('ResilientUpload against a failing proxy', () => {
  it('PATCH 500s and HEAD 500s (the production incident) resume at the server offset, never from 0', async () => {
    const server = new FakeTusServer(ENDPOINT);
    server.sessions.set('s1', 'v1');
    const { upload, done, progress, reconnecting } = run({ server });
    // After two chunks: PATCH 500, then HEAD 500 twice, then a network error
    let patches = 0;
    const original = server.createRequest.bind(server);
    server.createRequest = (method, url) => {
      if (method === 'PATCH' && ++patches === 3) {
        server.fail({ method: 'PATCH', status: 500 }, { method: 'HEAD', status: 500 }, { method: 'HEAD', status: 502 }, { method: 'PATCH', network: true });
      }
      return original(method, url);
    };
    await upload.start();
    const result = await done;
    expect(result).toEqual({ ok: true });
    expect(posts(server)).toBe(1); // one upload, never re-created
    expect(nonDecreasing(patchOffsets(server))).toBe(true);
    expect(patchOffsets(server)).toEqual([0, 1, 2, 3, 4, 5].map((n) => n * CHUNK));
    expect(nonDecreasing(progress)).toBe(true);
    expect(progress[progress.length - 1]).toBe(6 * CHUNK);
    expect(reconnecting).toEqual([true, false]);
  });

  it('a reload resumes the stored upload URL of this video (no new upload, no bytes re-sent)', async () => {
    const server = new FakeTusServer(ENDPOINT);
    server.sessions.set('s1', 'v1');
    const storage = new MemoryUrlStorage();
    const first = run({ server, storage });
    let patches = 0;
    const original = server.createRequest.bind(server);
    server.createRequest = (method, url) => {
      if (method === 'PATCH' && ++patches === 4) void first.upload.abort(); // the tab closes mid-upload
      return original(method, url);
    };
    await first.upload.start();
    await new Promise((r) => setTimeout(r, 20));
    server.createRequest = original;
    const offsetAtReload = [...server.uploads.values()][0].offset;
    expect(offsetAtReload).toBeGreaterThan(0);

    const second = run({ server, storage }); // new page, same file, same video
    await second.upload.start();
    expect(await second.done).toEqual({ ok: true });
    expect(posts(server)).toBe(1);
    expect(nonDecreasing(patchOffsets(server))).toBe(true);
    expect(Math.min(...patchOffsets(server).slice(patchOffsets(server).indexOf(offsetAtReload)))).toBe(offsetAtReload);
  });

  it('a lost session (PATCH 404) re-authorises the SAME video and resumes its Bunny upload', async () => {
    const server = new FakeTusServer(ENDPOINT);
    server.sessions.set('s1', 'v1');
    let uploadId = '';
    const reauthorise = jest.fn(async (videoId: string): Promise<ReauthoriseResult> => {
      server.sessions.set('s2', videoId);
      return { kind: 'grant', tusSessionId: 's2', tusUploadId: uploadId };
    });
    const { upload, done } = run({ server, reauthorise });
    let patches = 0;
    const original = server.createRequest.bind(server);
    server.createRequest = (method, url) => {
      if (method === 'PATCH' && ++patches === 3) {
        uploadId = url.split('/').pop()!;
        server.fail({ method: 'PATCH', status: 404 });
      }
      return original(method, url);
    };
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(reauthorise).toHaveBeenCalledWith('v1');
    expect(posts(server)).toBe(1);
    expect(nonDecreasing(patchOffsets(server))).toBe(true);
  });

  it('an expired initiate session (POST 404, queued bulk file) gets a new session for the same video', async () => {
    const server = new FakeTusServer(ENDPOINT);
    const reauthorise = jest.fn(async (videoId: string): Promise<ReauthoriseResult> => {
      server.sessions.set('fresh', videoId);
      return { kind: 'grant', tusSessionId: 'fresh' };
    });
    const { upload, done } = run({ server, reauthorise, tusSessionId: 'expired' });
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(reauthorise).toHaveBeenCalledTimes(1);
    expect([...server.uploads.values()][0]).toMatchObject({ videoId: 'v1', offset: 6 * CHUNK });
  });

  it('when Bunny lost the bytes (HEAD 404) it starts over in the same video, and says so honestly', async () => {
    const server = new FakeTusServer(ENDPOINT);
    server.sessions.set('s1', 'v1');
    const reauthorise = async (): Promise<ReauthoriseResult> => ({ kind: 'grant', tusSessionId: 's1', tusUploadId: 'gone.v1' });
    const { upload, done, progress } = run({ server, uploadUrl: `${ENDPOINT}/gone.v1`, reauthorise });
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(posts(server)).toBe(1);
    expect(progress[progress.length - 1]).toBe(6 * CHUNK);
  });

  it('a resumed upload whose HEAD answers 404 for a moment (a Bunny blip) resumes at its offset, no second upload', async () => {
    const server = new FakeTusServer(ENDPOINT);
    server.sessions.set('s1', 'v1');
    const storage = new MemoryUrlStorage();
    const first = run({ server, storage });
    let patches = 0;
    const original = server.createRequest.bind(server);
    server.createRequest = (method, url) => {
      if (method === 'PATCH' && ++patches === 3) void first.upload.abort(); // interrupted after two chunks
      return original(method, url);
    };
    await first.upload.start();
    await new Promise((r) => setTimeout(r, 20));
    server.createRequest = original;
    const [earlier] = [...server.uploads.entries()];
    const offsetBefore = earlier[1].offset;
    expect(offsetBefore).toBeGreaterThan(0);

    // A fresh browser (nothing stored): the server hands back the earlier upload; Bunny's HEAD says 404 twice
    server.fail({ method: 'HEAD', status: 404 }, { method: 'HEAD', status: 404 });
    const second = run({ server, uploadUrl: `${ENDPOINT}/${earlier[0]}` });
    await second.upload.start();
    expect(await second.done).toEqual({ ok: true });
    expect(posts(server)).toBe(1); // only the first attempt's
    const after = patchOffsets(server).slice(patchOffsets(server).indexOf(offsetBefore));
    expect(after[0]).toBe(offsetBefore);
    expect(nonDecreasing(after)).toBe(true);
  });

  it('a finished upload found on re-authorisation counts as success', async () => {
    const server = new FakeTusServer(ENDPOINT);
    const { upload, done } = run({ server, tusSessionId: 'expired', reauthorise: async () => ({ kind: 'completed' }) });
    await upload.start();
    expect(await done).toEqual({ ok: true });
  });

  it('a 401 (expired token) asks for a fresh token and carries on', async () => {
    const server = new FakeTusServer(ENDPOINT);
    server.sessions.set('s1', 'v1');
    const getAuthorization = jest.fn(async (force: boolean) => (force ? 'Bearer fresh' : 'Bearer old'));
    const { upload, done } = run({ server, getAuthorization });
    let patches = 0;
    const original = server.createRequest.bind(server);
    server.createRequest = (method, url) => {
      if (method === 'PATCH' && ++patches === 2) server.fail({ method: 'PATCH', status: 401 });
      return original(method, url);
    };
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(getAuthorization).toHaveBeenCalledWith(true);
    expect(posts(server)).toBe(1);
  });

  it('a fatal error (403) fails the file without retrying forever', async () => {
    const server = new FakeTusServer(ENDPOINT);
    server.sessions.set('s1', 'v1');
    server.fail({ method: 'POST', status: 403 });
    const reportFailure = jest.fn(async () => true);
    const { upload, done } = run({ server, reportFailure });
    await upload.start();
    const result = await done;
    expect(result.ok).toBe(false);
    // never silent: the video is flagged for a re-upload, once
    expect(reportFailure).toHaveBeenCalledTimes(1);
    expect(reportFailure).toHaveBeenCalledWith('v1', expect.any(String));
  });

  it('a successful upload reports nothing', async () => {
    const server = new FakeTusServer(ENDPOINT);
    server.sessions.set('s1', 'v1');
    const reportFailure = jest.fn(async () => true);
    const { upload, done } = run({ server, reportFailure });
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(reportFailure).not.toHaveBeenCalled();
  });
});

describe('ResilientUpload on bad internet (AUN-959)', () => {
  const ready = () => {
    const server = new FakeTusServer(ENDPOINT);
    server.sessions.set('s1', 'v1');
    return server;
  };

  it('goes on inside a piece that was cut: only what never arrived is sent again', async () => {
    const server = ready();
    server.cutAfter = 700;
    const { upload, done, saved } = run({ server });
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(posts(server)).toBe(1);
    expect(patchOffsets(server)[0]).toBe(700);
    expect(saved[0]).toBe(700);
  });

  it('never gives up: hundreds of failed tries later it still finishes, in one upload', async () => {
    const server = ready();
    server.fail({ method: 'PATCH', network: true }, ...Array.from({ length: 300 }, (_, i): Failure => (i % 3 ? { method: 'HEAD', network: true } : { method: 'HEAD', status: 503 })));
    const waits: number[] = [];
    const { upload, done, states } = run({ server, sleep: async (ms) => { waits.push(ms); } });
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(posts(server)).toBe(1);
    expect(states).toEqual(['waiting', 'sending']);
    // The waits grow and stay at about five minutes for a server that is down, and short without a connection
    expect(waits[0]).toBe(0);
    expect(Math.max(...waits)).toBeLessThanOrEqual(375_000);
    const late = waits.slice(10);
    expect(late.filter((ms) => ms >= 225_000).length).toBeGreaterThan(80);
    expect(late.filter((ms) => ms < 225_000).every((ms) => ms >= 15_000 && ms <= 25_000)).toBe(true);
  });

  it('a short break passes without a word', async () => {
    const server = ready();
    server.fail({ method: 'PATCH', network: true }, { method: 'HEAD', network: true });
    const { upload, done, states } = run({ server });
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(states).toEqual([]);
  });

  it('a dead connection that says nothing is ended, and the upload goes on', async () => {
    const server = ready();
    server.fail({ method: 'PATCH', silent: true });
    const { upload, done } = run({ server, silenceMs: 30 });
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(posts(server)).toBe(1);
  });

  it('the wait after the last byte is not taken for a slow line', async () => {
    const memory = new LineMemory(null);
    memory.arrived(50_000_000, Date.now());
    const { upload, done } = run({ server: ready(), file: fileOf(1), memory });
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(memory.speed()).toBe(50_000_000);
  });

  it('no answer to "create": the same upload is asked for, never made a second time', async () => {
    const server = ready();
    server.uploads.set('u9.v1', { offset: CHUNK, size: fileOf(6).size, videoId: 'v1' });
    server.fail({ method: 'POST', silent: true });
    const { upload, done } = run({ server, silenceMs: 30, reauthorise: async () => ({ kind: 'grant', tusSessionId: 's1', tusUploadId: 'u9.v1', tusUploadFileName: 'talk.mp4' }) });
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(posts(server)).toBe(0);
    expect(patchOffsets(server)[0]).toBe(CHUNK);
  });

  it('tries again at once when the internet is back', async () => {
    const server = ready();
    server.fail({ method: 'PATCH', network: true }, ...Array.from({ length: 4 }, (): Failure => ({ method: 'HEAD', network: true })));
    let waiting = 0;
    // The real wait, but far longer than this test: only the event can end it
    const { upload, done } = run({ server, sleep: (ms) => (ms < 5000 ? Promise.resolve() : (waiting++, waitForRetry(600_000))) });
    await upload.start();
    while (!waiting) await new Promise((r) => setTimeout(r, 5));
    window.dispatchEvent(new Event('online'));
    await new Promise((r) => setTimeout(r, 20));
    window.dispatchEvent(new Event('online'));
    expect(await done).toEqual({ ok: true });
  });

  it('goes on from a LOWER offset than it sent when the server lost a part: same upload, no error, the number never goes back', async () => {
    const server = ready();
    const { upload, done, progress, states } = run({ server });
    let patches = 0;
    const original = server.createRequest.bind(server);
    server.createRequest = (method, url) => {
      if (method === 'PATCH' && ++patches === 4) {
        [...server.uploads.values()][0].offset = CHUNK; // three pieces were answered, the server has one
      }
      return original(method, url);
    };
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(posts(server)).toBe(1);
    expect(new Set(server.log.filter((l) => l.method !== 'POST').map((l) => l.url)).size).toBe(1);
    expect(patchOffsets(server).slice(3)[0]).toBe(CHUNK);
    expect(nonDecreasing(progress)).toBe(true);
    expect(states).toEqual([]);
  });

  it('goes on when a piece is answered with a lower offset than it began at', async () => {
    const server = ready();
    const { upload, done } = run({ server });
    let patches = 0;
    const original = server.createRequest.bind(server);
    server.createRequest = (method, url) => {
      const req = original(method, url);
      if (method !== 'PATCH' || ++patches !== 3) return req;
      return {
        ...req,
        send: async (body: unknown) => {
          await req.send(body as Blob);
          const up = [...server.uploads.values()][0];
          up.offset = CHUNK;
          return { getStatus: () => 204, getHeader: (h: string) => (h === 'Upload-Offset' ? String(CHUNK) : undefined), getBody: () => '', getUnderlyingObject: () => null };
        },
      } as HttpRequest;
    };
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(posts(server)).toBe(1);
    expect([...server.uploads.values()][0].offset).toBe(6 * CHUNK);
  });

  it('starts again only when the server says so: a 410 upload is opened again and keeps its bytes', async () => {
    const server = ready();
    let id = '';
    const reauthorise = jest.fn(async (): Promise<ReauthoriseResult> => ({ kind: 'grant', tusSessionId: 's1', tusUploadId: id }));
    const { upload, done } = run({ server, reauthorise });
    let patches = 0;
    const original = server.createRequest.bind(server);
    server.createRequest = (method, url) => {
      if (method === 'PATCH' && ++patches === 3) {
        id = url.split('/').pop()!;
        server.fail({ method: 'PATCH', status: 410 });
      }
      return original(method, url);
    };
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(reauthorise).toHaveBeenCalledTimes(1);
    expect(posts(server)).toBe(1);
    expect(patchOffsets(server)).toEqual([0, 1, 2, 3, 4, 5].map((n) => n * CHUNK));
  });

  it('a lost answer to "create" asks for the upload instead of making a second one', async () => {
    const server = ready();
    const original = server.createRequest.bind(server);
    let created = 0;
    server.createRequest = (method, url) => {
      const req = original(method, url);
      if (method !== 'POST' || ++created > 1) return req;
      return { ...req, send: async (body: unknown) => { await req.send(body as Blob); throw new Error('the answer was lost'); } } as HttpRequest;
    };
    const reauthorise = async (): Promise<ReauthoriseResult> => ({ kind: 'grant', tusSessionId: 's1', tusUploadId: [...server.uploads.keys()][0], tusUploadFileName: 'talk.mp4' });
    const { upload, done } = run({ server, reauthorise });
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(posts(server)).toBe(1);
  });

  it('signed out: waits for the person, keeps what is saved, and goes on by itself afterwards', async () => {
    const server = ready();
    let token: string | null = 'Bearer t';
    const states: string[] = [];
    let checks = 0;
    const made = run({
      server,
      getAuthorization: async () => token,
      sleep: async () => {
        if (token) return;
        states.push(...made.states);
        if (++checks === 3) token = 'Bearer again';
      },
    });
    let patches = 0;
    const original = server.createRequest.bind(server);
    server.createRequest = (method, url) => {
      if (method === 'PATCH' && ++patches === 3) token = null;
      return original(method, url);
    };
    await made.upload.start();
    expect(await made.done).toEqual({ ok: true });
    expect(states).toContain('signin');
    expect(posts(server)).toBe(1);
    expect(patchOffsets(server)).toEqual([0, 1, 2, 3, 4, 5].map((n) => n * CHUNK));
  });

  it('a token that could not be fetched is a lost connection, not a sign-out', async () => {
    const server = ready();
    let calls = 0;
    const { upload, done, states } = run({ server, getAuthorization: async () => { if (++calls < 3) throw new Error('offline'); return 'Bearer t'; } });
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(states).not.toContain('signin');
  });

  it('says why it stopped: the video was deleted, the account may not, the file is gone', async () => {
    const deleted = ready();
    deleted.fail({ method: 'POST', status: 404 });
    const one = run({ server: deleted, reauthorise: async () => ({ kind: 'gone', message: 'Video not found' }) });
    await one.upload.start();
    expect((await one.done).error).toMatchObject({ name: 'UploadStopped', reason: 'deleted' });

    const long = ready();
    long.fail({ method: 'POST', status: 404 });
    const answer = jest.fn(async () => ({ ok: false, status: 413, json: async () => ({ success: false, code: 'upload_too_large', problem: 'video_too_long' }) }));
    const measured = run({ server: long, reauthorise: () => requestUploadResume('https://api.test', 'v1', {}, answer as unknown as typeof fetch) });
    await measured.upload.start();
    expect((await measured.done).error).toMatchObject({ name: 'UploadStopped', reason: 'long' });

    const refused = ready();
    refused.fail({ method: 'POST', status: 403 });
    const two = run({ server: refused });
    await two.upload.start();
    expect((await two.done).error).toMatchObject({ reason: 'account' });

    const server = ready();
    const file = fileOf(6);
    let patches = 0;
    const original = server.createRequest.bind(server);
    server.createRequest = (method, url) => {
      if (method === 'PATCH' && ++patches === 3) {
        file.slice = () => { throw Object.assign(new Error('moved'), { name: 'NotReadableError' }); };
        server.fail({ method: 'PATCH', network: true });
      }
      return original(method, url);
    };
    const reportFailure = jest.fn(async () => true);
    const three = run({ server, file, reportFailure });
    await three.upload.start();
    const { error } = await three.done;
    expect(error).toBeInstanceOf(UploadStopped);
    expect(error).toMatchObject({ reason: 'file' });
    // The person chooses it again: nothing for the server to flag
    expect(reportFailure).not.toHaveBeenCalled();
  });

  it('pause ends every wait, and going on asks the server first', async () => {
    const server = ready();
    server.fail({ method: 'PATCH', network: true }, ...Array.from({ length: 3 }, (): Failure => ({ method: 'HEAD', network: true })));
    let slept!: () => void;
    const sleeping = new Promise<void>((r) => { slept = r; });
    const { upload, done, goingOn } = run({ server, sleep: (ms) => (ms < 5000 ? Promise.resolve() : (slept(), new Promise<void>(() => undefined))) });
    await upload.start();
    await sleeping;
    await upload.abort();
    const before = server.log.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(server.log.length).toBe(before);
    [...server.uploads.values()][0].offset = 2 * CHUNK;
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(server.log[before].method).toBe('HEAD');
    expect(goingOn).toEqual([2 * CHUNK]);
  });
});

describe('a new session while it runs', () => {
  const ready = () => {
    const server = new FakeTusServer(ENDPOINT);
    server.sessions.set('s1', 'v1');
    server.sessions.set('s2', 'v1');
    return server;
  };
  /** The upload of another file, which the video's record names */
  const another = (server: FakeTusServer) => server.uploads.set('other.v1', { offset: 3 * CHUNK, size: 6 * CHUNK, videoId: 'v1' });

  it('goes on in its own upload, also when the server names another one of the same size', async () => {
    const server = ready();
    const { upload, done } = run({
      server,
      reauthorise: async () => {
        another(server);
        return { kind: 'grant', tusSessionId: 's2', tusUploadId: 'other.v1', tusUploadFileSize: 6 * CHUNK, tusUploadFileName: 'talk.mp4' };
      },
    });
    let patches = 0;
    const original = server.createRequest.bind(server);
    server.createRequest = (method, url) => {
      if (method === 'PATCH' && ++patches === 3) server.fail({ method: 'PATCH', status: 404 });
      return original(method, url);
    };
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(posts(server)).toBe(1);
    expect(patchOffsets(server)).toEqual([0, 1, 2, 3, 4, 5].map((n) => n * CHUNK));
    expect(server.uploads.get('other.v1')!.offset).toBe(3 * CHUNK);
  });

  it.each([
    ['another name, no hash', { tusUploadFileName: 'other.mp4' }, undefined],
    ['the same name, another hash', { tusUploadFileName: 'talk.mp4', tusUploadFileHash: 'h1' }, 'h2'],
    ['nothing known about it', {}, 'h2'],
  ])('its session was over before it began, and the earlier upload is of another file (%s): from 0', async (_, more, fileHash) => {
    const server = ready();
    another(server);
    const { upload, done } = run({
      server, fileHash, tusSessionId: 'expired',
      reauthorise: async () => ({ kind: 'grant', tusSessionId: 's2', tusUploadId: 'other.v1', tusUploadFileSize: 6 * CHUNK, ...more }),
    });
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(posts(server)).toBe(1);
    expect(patchOffsets(server)[0]).toBe(0);
    expect(server.uploads.get('other.v1')!.offset).toBe(3 * CHUNK);
  });

  it('a renamed file with the same hash goes on in the earlier upload', async () => {
    const server = ready();
    another(server);
    const { upload, done } = run({
      server, fileHash: 'h1', tusSessionId: 'expired',
      reauthorise: async () => ({ kind: 'grant', tusSessionId: 's2', tusUploadId: 'other.v1', tusUploadFileSize: 6 * CHUNK, tusUploadFileName: 'old.mp4', tusUploadFileHash: 'h1' }),
    });
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(posts(server)).toBe(0);
    expect(patchOffsets(server)[0]).toBe(3 * CHUNK);
  });

  it('an upload closed for good (410) is left for a new one when the server names none', async () => {
    const server = ready();
    const { upload, done } = run({ server, reauthorise: async () => ({ kind: 'grant', tusSessionId: 's2' }) });
    let patches = 0;
    const original = server.createRequest.bind(server);
    server.createRequest = (method, url) => {
      if (method === 'PATCH' && ++patches === 3) server.fail({ method: 'PATCH', status: 410 });
      return original(method, url);
    };
    await upload.start();
    expect(await done).toEqual({ ok: true });
    expect(posts(server)).toBe(2);
  });

  it('the stored upload of another content under the same name, size and date is not picked up', async () => {
    const server = ready();
    const storage = new MemoryUrlStorage();
    const first = run({ server, storage, fileHash: 'h1' });
    let patches = 0;
    const original = server.createRequest.bind(server);
    server.createRequest = (method, url) => {
      if (method === 'PATCH' && ++patches === 3) void first.upload.abort();
      return original(method, url);
    };
    await first.upload.start();
    await new Promise((r) => setTimeout(r, 20));
    server.createRequest = original;
    const second = run({ server, storage, fileHash: 'h2' });
    await second.upload.start();
    expect(await second.done).toEqual({ ok: true });
    expect(posts(server)).toBe(2);
  });
});

describe('reportUploadFailure', () => {
  const res = (status: number) => ({ ok: status < 300, status }) as Response;
  const sleep = async () => undefined;
  it('posts the reason to the failed endpoint', async () => {
    const f = jest.fn(async () => res(200));
    await expect(reportUploadFailure('https://api.test/', 'v 1', { Authorization: 'Bearer t' }, 'gone', { fetchImpl: f as unknown as typeof fetch, sleep })).resolves.toBe(true);
    expect(f).toHaveBeenCalledWith('https://api.test/api/videos/upload/failed/v%201', expect.objectContaining({
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'gone' }),
    }));
  });
  it('retries network errors and 5xx, stops on a final answer, never throws', async () => {
    const f = jest.fn().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(res(503)).mockResolvedValueOnce(res(200));
    await expect(reportUploadFailure('a', 'v', {}, 'r', { fetchImpl: f as unknown as typeof fetch, sleep })).resolves.toBe(true);
    expect(f).toHaveBeenCalledTimes(3);
    const finished = jest.fn(async () => res(409));
    await expect(reportUploadFailure('a', 'v', {}, 'r', { fetchImpl: finished as unknown as typeof fetch, sleep })).resolves.toBe(false);
    expect(finished).toHaveBeenCalledTimes(1);
    const down = jest.fn(async () => { throw new TypeError('offline'); });
    await expect(reportUploadFailure('a', 'v', {}, 'r', { fetchImpl: down as unknown as typeof fetch, sleep })).resolves.toBe(false);
    expect(down).toHaveBeenCalledTimes(4);
  });
});
