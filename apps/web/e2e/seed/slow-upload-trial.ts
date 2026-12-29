/**
 * Uploads to QA over slow and broken lines (docs/media-delivery/SLOW-UPLOADS.md), sent as the apps and the website do:
 * pieces sized to the line, HEAD after every break. Says how long each took and how much was sent, and that the finished
 * file plays. The QA creator seed account, QA hosts only; the videos are private and deleted afterwards.
 *   QA_SEED_PASSWORD=… npx tsx e2e/seed/slow-upload-trial.ts [very-slow] [broken] [silent] [comes-and-goes] [several] [pause]
 * Env: TRIAL_PAUSE_SECONDS (how long the device is away in `pause`, default 300), TRIAL_WAIT_SECONDS (how long to wait until it plays, default 600).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { chromium } from '@playwright/test';
import { ApiClient } from './seed-api';
import { loginWithPassword, type AuthConfig } from './seed-auth';
import { maskSecret } from './seed-logger';
import { SEED_EMAIL_DOMAIN } from './seed-config';
import { listOwnChannels } from './seed-users';

const HOST = 'videos.api.qa.alummahnow.net';
/** `uploads` go over one line at the same time. `pause`: the device goes away once, in the middle */
const KINDS = {
  'very-slow': { line: 'very-slow', size: 600_000 },
  broken: { line: 'slow-broken', size: 1_500_000 },
  silent: { line: 'slow-broken', size: 1_500_000, cutMode: 'silent' },
  'comes-and-goes': { line: 'comes-and-goes', size: 10_000_000 },
  several: { line: 'slow-broken', size: 600_000, uploads: 3 },
  pause: { line: 'slow-broken', size: 1_000_000, pause: true },
} as const;
type Kind = keyof typeof KINDS;
const LIMIT_MS = 10 * 60_000;
const PAUSE_MS = Number(process.env.TRIAL_PAUSE_SECONDS || 300) * 1000;
const WAIT_MS = Number(process.env.TRIAL_WAIT_SECONDS || 600) * 1000;
/** Nothing moved for this long: the client gives the request up */
const STALL_MS = 15_000;
const MIN_PIECE = 64 * 1024;
const auth: AuthConfig = {
  issuerUrl: 'https://auth.qa.alummahnow.net',
  webUrl: 'https://videos.qa.alummahnow.net',
  clientId: 'e0de3c30-0304-4ac4-86d6-1e185dec0439',
};
const api = new ApiClient(`https://${HOST}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (line: string) => process.stdout.write(`${line}\n`);
interface Line { port: number; stats(): { up: number; down: number; cuts: number }; close(): Promise<void> }

/** Ten seconds of video of about `size` bytes, never the same twice. */
function makeFile(size: number): Buffer {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'slow-trial-')), 'trial.mp4');
  const seed = Math.floor(Math.random() * 1e6);
  const rate = `${Math.round((size * 8) / 10_000) - 70}k`;
  const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=640x360:r=25,noise=alls=40:allf=t:all_seed=${seed}`, '-f', 'lavfi', '-i', `sine=f=${300 + (seed % 500)}`,
    '-t', '10', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', rate, '-maxrate', rate, '-bufsize', rate, '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', file]);
  if (made.status !== 0) throw new Error(`ffmpeg: ${made.stderr}`);
  const data = fs.readFileSync(file);
  fs.rmSync(path.dirname(file), { recursive: true });
  return data;
}

/** One device's connection to the upload server through the slow line, opened again when it broke. */
class Connection {
  private socket: tls.TLSSocket | null = null;
  constructor(private readonly slow: Line) {}

  private open(): Promise<tls.TLSSocket> {
    if (this.socket && !this.socket.destroyed && this.socket.writable) return Promise.resolve(this.socket);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no connection')), STALL_MS);
      http.request({ port: this.slow.port, method: 'CONNECT', path: `${HOST}:443`, headers: { host: `${HOST}:443` } }).on('error', reject).on('connect', (_res, raw) => {
        raw.on('error', reject);
        const socket = tls.connect({ socket: raw, servername: HOST }, () => { clearTimeout(timer); this.socket = socket; resolve(socket); });
        socket.on('error', reject);
      }).end();
    });
  }

  close() {
    this.socket?.destroy();
    this.socket = null;
  }

  async send(token: string, method: string, target: string, headers: Record<string, string> = {}, body?: Buffer): Promise<{ status: number; offset: number; text: string }> {
    const socket = await this.open();
    let watch: NodeJS.Timeout | undefined;
    let closed = () => {};
    try {
      return await new Promise((resolve, reject) => {
        const req = https.request({ createConnection: () => socket, host: HOST, method, path: target, headers: { Connection: 'keep-alive', 'Tus-Resumable': '1.0.0', Authorization: `Bearer ${token}`, ...headers } }, (res) => {
          let text = '';
          res.setEncoding('utf8').on('data', (d) => (text += d)).on('error', reject).on('end', () => resolve({ status: res.statusCode!, offset: Number(res.headers['upload-offset'] ?? NaN), text: text.slice(0, 200) }));
        });
        let moved = -1;
        watch = setInterval(() => {
          const now = this.slow.stats().up + this.slow.stats().down;
          if (now === moved) req.destroy(new Error('silent'));
          moved = now;
        }, STALL_MS);
        closed = () => reject(new Error('cut'));
        socket.once('close', closed);
        req.on('error', reject).end(body);
      });
    } catch (error) {
      this.close();
      throw error;
    } finally {
      clearInterval(watch);
      socket.off('close', closed);
    }
  }
}

/** Sends the file; answers what it took. Each piece lasts at most 10 seconds and 1/12 of the time the line usually holds. */
async function sendFile(slow: Line, signIn: () => Promise<string>, target: string, data: Buffer, pause: boolean) {
  const connection = new Connection(slow);
  let token = '';
  let [offset, size, breaks, pieces, back] = [0, MIN_PIECE, 0, 0, 0];
  let holds: number | null = null;
  let paused = !pause;
  let since = Date.now();
  const start = since;
  let known = true;
  try {
    while (offset < data.length) {
      if (Date.now() - start > LIMIT_MS + (pause ? PAUSE_MS : 0)) break;
      if (!paused && offset > data.length / 3) {
        paused = true;
        connection.close();
        say(`  away for ${PAUSE_MS / 1000} s at ${offset} of ${data.length}`);
        await sleep(PAUSE_MS);
        since = Date.now();
        known = false;
      }
      try {
        token = await signIn();
        if (!known) {
          const head = await connection.send(token, 'HEAD', target);
          if (head.status !== 200) throw new Error(`HEAD ${head.status}`);
          if (head.offset < offset) back++;
          offset = head.offset;
          known = true;
          continue;
        }
        const piece = data.subarray(offset, offset + size);
        const from = Date.now();
        const res = await connection.send(token, 'PATCH', target, { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset), 'Content-Length': String(piece.length) }, piece);
        if (res.status !== 204) throw new Error(`PATCH ${res.status} ${res.text}`);
        pieces++;
        offset = res.offset;
        const seconds = Math.min(10_000, holds === null ? Infinity : holds / 12);
        size = Math.max(MIN_PIECE, Math.min(size * 2, Math.round((piece.length / (Date.now() - from)) * seconds)));
      } catch (error) {
        if (known) {
          breaks++;
          const held = Date.now() - since;
          holds = holds === null ? held : (holds + held) / 2;
          size = Math.max(MIN_PIECE, size >> 1);
        }
        known = false;
        connection.close();
        if (!/cut|silent|no connection|ECONN|socket|hang up|TLS/i.test(String(error))) say(`  ${error instanceof Error ? error.message : error}`);
        await sleep(1000);
        since = Date.now();
      }
    }
  } finally {
    connection.close();
  }
  return { finished: offset >= data.length, offset, breaks, pieces, back, seconds: Math.round((Date.now() - start) / 1000) };
}

async function plays(name: string, videoId: string, token: string, channelId: string): Promise<boolean> {
  const from = Date.now();
  let last = '';
  while (Date.now() - from < WAIT_MS) {
    const { data } = await api.get<{ result?: Record<string, unknown> }>(`/api/videos/${videoId}/upload-status`, { token, channelId });
    const status = String(data.result?.status);
    if (status !== last) say(`[${name}] +${Math.round((Date.now() - from) / 1000)} s ${status}`);
    last = status;
    if (status === 'ready') return true;
    if (status === 'failed') return false;
    await sleep(10_000);
  }
  return false;
}

async function trial(kind: Kind, signIn: () => Promise<string>, channelId: string): Promise<boolean> {
  const { line, size, cutMode = 'reset', uploads = 1, pause = false }: { line: string; size: number; cutMode?: string; uploads?: number; pause?: boolean } = KINDS[kind];
  // Outside this app's TypeScript project, so not a static import
  const { LINES, startSlowLine } = await import(new URL('../../../../scripts/slow-line/slow-line.mjs', import.meta.url).href);
  const slow: Line = await startSlowLine({ line: LINES[line], cutMode, seed: Date.now() });
  const b64 = (v: string) => Buffer.from(v).toString('base64');
  const one = async (i: number): Promise<{ ok: boolean; bytes: number }> => {
    const name = uploads > 1 ? `${kind} ${i + 1}` : kind;
    const token = await signIn();
    const data = makeFile(size);
    const started = await api.post<{ result?: { videoId?: string; tusSessionId?: string } }>('/api/videos/upload/initiate',
      { title: `Slow line trial ${name} ${new Date().toISOString()}`, description: 'Upload trial over a slow line (deleted after)', fileSize: data.length, mimeType: 'video/mp4', isPublic: false, tags: '' }, { token, channelId });
    const videoId = started.data.result?.videoId;
    const session = started.data.result?.tusSessionId;
    if (!videoId || !session) throw new Error('initiate returned no videoId/tusSessionId');
    maskSecret(session);
    try {
      const created = await api.request('/api/videos/tus', { method: 'POST', token, headers: {
        'Tus-Resumable': '1.0.0', 'Upload-Length': String(data.length),
        'Upload-Metadata': `tusSessionId ${b64(session)},videoId ${b64(videoId)},filename ${b64('trial.mp4')},filetype ${b64('video/mp4')}`,
      } });
      const got = await sendFile(slow, signIn, new URL(created.headers.get('Location')!).pathname, data, pause);
      say(`[${name}] ${got.finished ? 'all sent' : `NOT finished at ${got.offset}`}: ${data.length} bytes in ${got.seconds} s, ${got.pieces} pieces, ${got.breaks} breaks, the offset went back ${got.back} times`);
      if (!got.finished) return { ok: false, bytes: data.length };
      const now = await signIn();
      await api.post('/api/videos/upload/complete', { videoId, fileSize: data.length, duration: 10 }, { token: now, channelId });
      return { ok: got.back === 0 && (await plays(name, videoId, now, channelId)), bytes: data.length };
    } finally {
      const gone = await api.request(`/api/videos/${videoId}/permanent`, { method: 'DELETE', token: await signIn(), channelId, allowStatus: [404] }).catch((e) => ({ status: String(e) }));
      say(`[${name}] ${videoId} deleted: ${gone.status}`);
    }
  };
  try {
    const all = await Promise.allSettled(Array.from({ length: uploads }, (_, i) => one(i)));
    const failed = all.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    const done = all.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    say(`[${kind}] ${(slow.stats().up / done.reduce((sum, d) => sum + d.bytes, 0)).toFixed(2)} times the file sent, ${slow.stats().cuts} cuts`);
    return done.every((d) => d.ok);
  } finally {
    await slow.close();
  }
}

async function main() {
  const password = process.env.QA_SEED_PASSWORD;
  if (!password) throw new Error('QA_SEED_PASSWORD is required');
  const asked = process.argv.slice(2);
  const kinds = (asked.length ? asked : Object.keys(KINDS)) as Kind[];
  for (const kind of kinds) if (!(kind in KINDS)) throw new Error(`Unknown trial ${kind}`);
  const login = async () => {
    const browser = await chromium.launch({ headless: true });
    const got = await loginWithPassword(browser, auth, `qa-creator@${SEED_EMAIL_DOMAIN}`, password).finally(() => browser.close());
    if (!got.ok) throw new Error(`qa-creator sign-in failed: ${got.reason}`);
    maskSecret(got.session.accessToken);
    return got.session;
  };
  // A sign-in every 4 minutes at most: the token of a slow upload must be a valid one when a piece ends
  let session = { at: Date.now(), value: login() };
  const signIn = async () => {
    if (Date.now() - session.at > 4 * 60_000) session = { at: Date.now(), value: login() };
    return (await session.value).accessToken;
  };
  const channel = (await listOwnChannels(api, await session.value)).find((c) => !c.isDeleted);
  if (!channel) throw new Error('qa-creator has no channel: run the seed');
  const results = await Promise.allSettled(kinds.map((kind) => trial(kind, signIn, channel.id)));
  for (const [i, r] of results.entries()) say(`[${kinds[i]}] ${r.status === 'fulfilled' ? (r.value ? 'OK: plays' : 'NOT OK') : `FAILED: ${r.reason}`}`);
  if (results.some((r) => r.status === 'rejected' || !r.value)) process.exitCode = 1;
}

main().catch((error) => {
  say(`Trial failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
