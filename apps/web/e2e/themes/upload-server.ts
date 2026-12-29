import { createHash } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { resolve as resolvePath } from 'node:path';
import type { Page } from '@playwright/test';

/**
 * An upload server behind a bad internet line, for slow-uploads.spec.ts. It keeps every byte that arrives,
 * like the API (docs/media-delivery/SLOW-UPLOADS.md): HEAD ends an open PATCH and answers the true offset,
 * a second PATCH is 423, a wrong offset 409. Every other call goes on to the suite's mock API.
 */
const MOCK_API = `http://127.0.0.1:${process.env.MOCK_API_PORT || 3158}`;

export interface Line {
  /** Bits per second and ms, as in slow-line.mjs */
  up: number;
  down: number;
  delay: number;
  cut?: [number, number];
}
export const KB = 1024;
/** 15 kB a second */
export const VERY_SLOW: Line = { up: 120_000, down: 480_000, delay: 400 };
export const FAIR: Line = { up: 4_000_000, down: 8_000_000, delay: 60 };

interface StoredUpload {
  id: string;
  videoId: string;
  size: number;
  name: string;
  hash?: string;
  parts: Buffer[];
  stored: number;
  open: { req: IncomingMessage; ended: Promise<void> } | null;
}

interface SlowLine {
  url: string;
  cut: () => void;
  setOnline: (on: boolean) => void;
  close: () => Promise<void>;
}

/** The repo's proxy. By path, because it is outside this TypeScript project */
const SLOW_LINE = resolvePath(__dirname, '../../../../scripts/slow-line/slow-line.mjs');
interface SlowLineModule {
  startSlowLine: (options: { line: Line; target: string; cutMode: 'reset' | 'silent' }) => Promise<SlowLine>;
}

export interface UploadServer {
  url: string;
  line: SlowLine;
  uploads: Map<string, StoredUpload>;
  /** Every tus request that reached the server: when (seconds), and how much of its body came */
  log: { at: number; method: string; id: string | null; offset: number | null; status: number; bytes: number }[];
  /** Bytes of files that came in, those sent twice included */
  received: () => number;
  /** Videos made so far */
  videos: string[];
  /** What the next answers say */
  answers: { finishBy?: string; deleted?: boolean; unauthorised?: boolean; refusal?: { status: number; body: Record<string, unknown> } };
  only: () => StoredUpload;
  sha: (upload: StoredUpload) => string;
  /** The server lost everything behind this byte */
  lose: (upload: StoredUpload, keep: number) => Promise<void>;
  close: () => Promise<void>;
}

const read = async (req: IncomingMessage) => {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return Buffer.concat(parts);
};
const metadataOf = (header: string | undefined) => Object.fromEntries((header ?? '').split(',').map((pair) => {
  const [key, value] = pair.trim().split(' ');
  return [key, Buffer.from(value ?? '', 'base64').toString()];
}));

export async function startUploadServer(shape: Line, opts: { cutMode?: 'reset' | 'silent'; keepsNothing?: boolean } = {}): Promise<UploadServer> {
  const uploads: UploadServer['uploads'] = new Map();
  const log: UploadServer['log'] = [];
  const videos: string[] = [];
  const answers: UploadServer['answers'] = {};
  let received = 0;
  const startedAt = Date.now();
  const now = () => (Date.now() - startedAt) / 1000;

  const endOpen = async (upload: StoredUpload) => {
    const { open } = upload;
    if (!open) return;
    open.req.destroy();
    await open.ended;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const { pathname, search } = new URL(req.url ?? '/', 'http://x');
    const method = req.method ?? 'GET';
    const cors = {
      'access-control-allow-origin': req.headers.origin ?? '*',
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': req.headers['access-control-request-headers'] ?? '*',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, HEAD, DELETE, OPTIONS',
      'access-control-expose-headers': 'Location, Upload-Offset, Upload-Length, Tus-Resumable',
      'access-control-max-age': '7200',
    };
    const say = (status: number, headers: Record<string, string> = {}, body?: unknown) => {
      if (res.destroyed) return;
      res.writeHead(status, { ...cors, 'tus-resumable': '1.0.0', ...headers, ...(body ? { 'content-type': 'application/json' } : {}) });
      res.end(body ? JSON.stringify(body) : undefined);
    };
    if (method === 'OPTIONS') return say(204);

    const tus = /^\/api\/videos\/tus(?:\/(.+))?$/.exec(pathname);
    if (tus) {
      const id = tus[1] ?? null;
      const offset = req.headers['upload-offset'] === undefined ? null : Number(req.headers['upload-offset']);
      const answer = (status: number, headers: Record<string, string> = {}, body?: unknown) => {
        log.push({ at: now(), method, id, offset, status, bytes: 0 });
        say(status, headers, body);
      };
      if (answers.unauthorised) {
        if (id && uploads.has(id)) await endOpen(uploads.get(id)!);
        return answer(401);
      }
      if (method === 'POST') {
        const { videoId, filename, filehash } = metadataOf(req.headers['upload-metadata'] as string | undefined);
        const upload: StoredUpload = { id: `u${uploads.size + 1}.${videoId}`, videoId, size: Number(req.headers['upload-length']), name: filename, hash: filehash, parts: [], stored: 0, open: null };
        uploads.set(upload.id, upload);
        return answer(201, { location: `${line.url}/api/videos/tus/${upload.id}`, 'upload-offset': '0' });
      }
      const upload = id ? uploads.get(id) : undefined;
      if (!upload || answers.deleted) return answer(404, {}, { error: 'gone' });
      if (method === 'HEAD') {
        await endOpen(upload);
        return answer(200, { 'upload-offset': String(upload.stored), 'upload-length': String(upload.size), 'cache-control': 'no-store' });
      }
      if (method === 'DELETE') {
        await endOpen(upload);
        uploads.delete(upload.id);
        return answer(204);
      }
      if (upload.open) return answer(423);
      if (offset !== upload.stored) return answer(409, { 'upload-offset': String(upload.stored) });
      let ended!: () => void;
      const open = { req, ended: new Promise<void>((resolve) => { ended = resolve; }) };
      upload.open = open;
      const entry = { at: now(), method, id, offset, status: 0, bytes: 0 };
      log.push(entry);
      try {
        for await (const part of req) {
          upload.parts.push(part as Buffer);
          upload.stored += (part as Buffer).length;
          received += (part as Buffer).length;
          entry.bytes += (part as Buffer).length;
        }
        entry.status = 204;
      } catch {
        // The line broke: what came is kept, unless this server keeps whole pieces only
        if (opts.keepsNothing) {
          upload.parts = [Buffer.concat(upload.parts).subarray(0, offset)];
          upload.stored = offset;
        }
      } finally {
        upload.open = null;
        ended();
      }
      if (entry.status) say(204, { 'upload-offset': String(upload.stored) });
      return;
    }

    const finishBy = answers.finishBy ? { finishBy: answers.finishBy } : {};
    const session = () => {
      const videoId = `sv${videos.length + 1}`;
      videos.push(videoId);
      return { videoId, tusSessionId: `s-${videoId}`, chunkSize: 0, resumable: true, expiresAt: '', status: 'uploading', ...finishBy };
    };
    if (method === 'POST' && pathname === '/api/videos/upload/batch/initiate') {
      const body = JSON.parse((await read(req)).toString()) as { videos: unknown[] };
      if (answers.refusal) return say(answers.refusal.status, {}, answers.refusal.body);
      return say(200, {}, { success: true, result: body.videos.map(session) });
    }
    if (method === 'POST' && pathname === '/api/videos/upload/initiate') {
      await read(req);
      if (answers.refusal) return say(answers.refusal.status, {}, answers.refusal.body);
      return say(200, {}, { success: true, result: session() });
    }
    const resume = /^\/api\/videos\/upload\/resume\/(.+)$/.exec(pathname);
    if (resume) {
      if (answers.deleted) return say(404, {}, { success: false, error: 'Video not found' });
      const upload = [...uploads.values()].find((u) => u.videoId === resume[1]);
      if (upload && upload.stored === upload.size) return say(409, {}, { success: false, completed: true });
      return say(200, {}, { success: true, result: { tusSessionId: `s-${resume[1]}`, ...(upload ? { tusUploadId: upload.id, tusUploadFileSize: upload.size, tusUploadFileName: upload.name, ...(upload.hash ? { tusUploadFileHash: upload.hash } : {}) } : {}), ...finishBy } });
    }
    if (pathname === '/api/videos/upload/complete') {
      const { videoId } = JSON.parse((await read(req)).toString()) as { videoId: string };
      return say(200, {}, { success: true, result: { videoId, status: 'processing', message: '' } });
    }
    const status = /^\/api\/videos\/(sv\d+)\/upload-status$/.exec(pathname);
    if (status) return say(200, {}, { success: true, result: { videoId: status[1], status: 'processing', progress: 0, ...finishBy } });

    // Everything else is the suite's mock API
    const body = method === 'GET' ? undefined : await read(req);
    const other = await fetch(`${MOCK_API}${pathname}${search}`, {
      method, body: body?.length ? new Uint8Array(body) : undefined,
      headers: { connection: 'close', ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), ...(body?.length ? { 'content-type': 'application/json' } : {}) },
    });
    return say(other.status, {}, await other.json().catch(() => ({})));
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => res.destroy());
  });
  // A very slow request is no attack here
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { startSlowLine } = (await import(SLOW_LINE)) as SlowLineModule;
  const line = await startSlowLine({ line: shape, target: `127.0.0.1:${(server.address() as AddressInfo).port}`, cutMode: opts.cutMode ?? 'reset' });

  return {
    url: line.url,
    line,
    uploads,
    log,
    received: () => received,
    videos,
    answers,
    only: () => {
      if (uploads.size !== 1) throw new Error(`expected one upload, there are ${uploads.size}`);
      return [...uploads.values()][0];
    },
    sha: (upload) => createHash('sha256').update(Buffer.concat(upload.parts)).digest('hex'),
    lose: async (upload, keep) => {
      await endOpen(upload);
      upload.parts = [Buffer.concat(upload.parts).subarray(0, keep)];
      upload.stored = Math.min(upload.stored, keep);
    },
    close: async () => {
      await line.close();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** The page's API is this server; the page itself is still loaded over the good line. */
export async function useUploadServer(page: Page, server: UploadServer) {
  await page.addInitScript((url) => {
    let config: Record<string, unknown> | undefined;
    Object.defineProperty(window, '__RUNTIME_CONFIG__', { configurable: true, get: () => config, set: (value) => { config = { ...value, API_URL: url }; } });
  }, server.url);
}
