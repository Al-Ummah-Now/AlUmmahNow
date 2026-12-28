/**
 * An upload to QA over a slow line that breaks (docs/media-delivery/SLOW-UPLOADS.md): what the server kept after a
 * clean and after a silent cut, and that the finished file plays. The QA creator seed account, QA hosts only; the
 * videos are private and deleted afterwards.
 *   QA_SEED_PASSWORD=… npx tsx e2e/seed/slow-upload-trial.ts [clean] [silent]
 * Env: TRIAL_WAIT_SECONDS (how long to wait until it plays, default 600).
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
const LINE = { up: 1_600_000, down: 4_000_000, delay: 200 };
/** Seconds after the start of a piece at which the line breaks */
const CUTS = [12, 25];
const WAIT_MS = Number(process.env.TRIAL_WAIT_SECONDS || 600) * 1000;
const auth: AuthConfig = {
  issuerUrl: 'https://auth.qa.alummahnow.net',
  webUrl: 'https://videos.qa.alummahnow.net',
  clientId: 'e0de3c30-0304-4ac4-86d6-1e185dec0439',
};
const api = new ApiClient(`https://${HOST}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (line: string) => process.stdout.write(`${line}\n`);

function makeFile(kind: string): Buffer {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'slow-trial-')), `${kind}.mp4`);
  const seed = Math.floor(Math.random() * 1e6);
  const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=640x360:r=25,noise=alls=40:allf=t:all_seed=${seed}`, '-f', 'lavfi', '-i', `sine=f=${300 + (seed % 500)}`,
    '-t', '20', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4M', '-maxrate', '4M', '-bufsize', '4M', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', file]);
  if (made.status !== 0) throw new Error(`ffmpeg: ${made.stderr}`);
  const data = fs.readFileSync(file);
  fs.rmSync(path.dirname(file), { recursive: true });
  return data;
}

/** One request through the slow line, on a connection of its own. */
function send(port: number, token: string, method: string, target: string, headers: Record<string, string>, body?: Buffer, onOpen?: (kill: () => void) => void) {
  return new Promise<{ status: number; offset: number; text: string; version: string }>((resolve, reject) => {
    const connect = http.request({ port, method: 'CONNECT', path: `${HOST}:443`, headers: { host: `${HOST}:443` } });
    connect.on('error', reject).on('connect', (_res, raw) => {
      const socket = tls.connect({ socket: raw, servername: HOST });
      raw.on('error', reject);
      socket.on('error', reject);
      const req = https.request({ createConnection: () => socket, host: HOST, method, path: target, headers: { 'Tus-Resumable': '1.0.0', Authorization: `Bearer ${token}`, ...headers } }, (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (d) => (text += d)).on('error', reject).on('end', () => {
          socket.destroy();
          resolve({ status: res.statusCode!, offset: Number(res.headers['upload-offset'] ?? NaN), text: text.slice(0, 200), version: String(res.headers['x-app-version'] ?? '') });
        });
      });
      req.on('error', reject);
      onOpen?.(() => { req.destroy(new Error('gave up: the line is silent')); socket.destroy(); });
      req.end(body);
    }).end();
  });
}

async function trial(kind: 'clean' | 'silent', token: string, channelId: string): Promise<boolean> {
  const data = makeFile(kind);
  const title = `Slow line trial ${kind} ${new Date().toISOString()}`;
  const started = await api.post<{ result?: { videoId?: string; tusSessionId?: string } }>('/api/videos/upload/initiate',
    { title, description: 'Upload trial over a slow line (deleted after)', fileSize: data.length, mimeType: 'video/mp4', isPublic: false, tags: '' }, { token, channelId });
  const videoId = started.data.result?.videoId;
  const session = started.data.result?.tusSessionId;
  if (!videoId || !session) throw new Error('initiate returned no videoId/tusSessionId');
  maskSecret(session);
  // Outside this app's TypeScript project, so not a static import
  const { startSlowLine } = await import(new URL('../../../../scripts/slow-line/slow-line.mjs', import.meta.url).href);
  const slow = await startSlowLine({ line: LINE, cutMode: kind === 'clean' ? 'reset' : 'silent' });
  let whole = false;
  try {
    const b64 = (v: string) => Buffer.from(v).toString('base64');
    const created = await api.request('/api/videos/tus', { method: 'POST', token, headers: {
      'Tus-Resumable': '1.0.0', 'Upload-Length': String(data.length),
      'Upload-Metadata': `tusSessionId ${b64(session)},videoId ${b64(videoId)},filename ${b64(`${kind}.mp4`)},filetype ${b64('video/mp4')}`,
    } });
    const target = new URL(created.headers.get('Location')!).pathname;
    say(`[${kind}] ${videoId}: ${data.length} bytes at ${LINE.up / 1000} kbit/s, sent as one piece`);
    let offset = 0;
    let tries = 0;
    const t0 = Date.now();
    const cuts = [...CUTS];
    while (offset < data.length && Date.now() - t0 < 240_000) {
      const cutAfter = cuts.shift();
      const before = slow.stats().up;
      let timer: NodeJS.Timeout | undefined;
      try {
        const body = data.subarray(offset);
        const res = await send(slow.port, token, 'PATCH', target, { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset), 'Content-Length': String(body.length) }, body, (kill) => {
          if (cutAfter) timer = setTimeout(() => { slow.cut(); if (kind === 'silent') setTimeout(kill, 3000); }, cutAfter * 1000);
        });
        if (res.status !== 204) throw new Error(`PATCH ${res.status} ${res.text}`);
        offset = res.offset;
      } catch (error) {
        clearTimeout(timer);
        const passed = slow.stats().up - before;
        const asked = Date.now();
        let head = await send(slow.port, token, 'HEAD', target, {}).catch(() => null);
        while (head?.status !== 200 && ++tries < 20) { await sleep(1000); head = await send(slow.port, token, 'HEAD', target, {}).catch(() => null); }
        if (head?.status !== 200) throw new Error(`HEAD ${head?.status}`);
        say(`[${kind}] broke (${error instanceof Error ? error.message : error}): ${passed} bytes had passed from offset ${offset}; the server has ${head.offset}, kept ${head.offset - offset} (${Math.round(((head.offset - offset) / passed) * 100)}%), HEAD answered in ${Date.now() - asked} ms`);
        offset = head.offset;
      }
    }
    const up = slow.stats().up;
    say(`[${kind}] ${offset === data.length ? 'all sent' : `NOT finished at ${offset}`} in ${Math.round((Date.now() - t0) / 1000)} s, ${(up / data.length).toFixed(2)} times the file sent`);
    if (offset < data.length) return false;
    await api.post('/api/videos/upload/complete', { videoId, fileSize: data.length, duration: 20 }, { token, channelId });
    const done = Date.now();
    let last = '';
    while (Date.now() - done < WAIT_MS) {
      const { data: body } = await api.get<{ result?: Record<string, unknown> }>(`/api/videos/${videoId}/upload-status`, { token, channelId });
      const now = JSON.stringify({ status: body.result?.status, progress: body.result?.progress, bunny: body.result?.encodingStatus });
      if (now !== last) say(`[${kind}] +${Math.round((Date.now() - done) / 1000)} s ${now}`);
      last = now;
      if (body.result?.status === 'ready') { whole = true; break; }
      if (body.result?.status === 'failed') break;
      await sleep(10_000);
    }
  } finally {
    await slow.close();
    const gone = await api.request(`/api/videos/${videoId}/permanent`, { method: 'DELETE', token, channelId, allowStatus: [404] }).catch((e) => ({ status: String(e) }));
    say(`[${kind}] deleted: ${gone.status}`);
  }
  return whole;
}

async function main() {
  const password = process.env.QA_SEED_PASSWORD;
  if (!password) throw new Error('QA_SEED_PASSWORD is required');
  const kinds = (process.argv.slice(2).length ? process.argv.slice(2) : ['clean', 'silent']) as ('clean' | 'silent')[];
  const browser = await chromium.launch({ headless: true });
  const login = await loginWithPassword(browser, auth, `qa-creator@${SEED_EMAIL_DOMAIN}`, password).finally(() => browser.close());
  if (!login.ok) throw new Error(`qa-creator sign-in failed: ${login.reason}`);
  const token = login.session.accessToken;
  maskSecret(token);
  const channel = (await listOwnChannels(api, login.session)).find((c) => !c.isDeleted);
  if (!channel) throw new Error('qa-creator has no channel: run the seed');
  const results = await Promise.allSettled(kinds.map((kind) => trial(kind, token, channel.id)));
  for (const [i, r] of results.entries()) say(`[${kinds[i]}] ${r.status === 'fulfilled' ? (r.value ? 'plays' : 'DOES NOT PLAY') : `FAILED: ${r.reason}`}`);
  if (results.some((r) => r.status === 'rejected' || !r.value)) process.exitCode = 1;
}

main().catch((error) => {
  say(`Trial failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
