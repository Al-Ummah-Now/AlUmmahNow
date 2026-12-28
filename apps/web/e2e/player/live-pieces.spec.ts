/**
 * The pieces of a stream sent from OBS over HTTPS, live and as its recording: MPEG-TS, what OBS sends now, and
 * fragmented MP4, what a stream begun with the settings before that goes on with. The pieces are made with OBS's own
 * ffmpeg options (fixtures/live/make.sh) and answered with the types the live edge gives them.
 */
import fs from 'fs';
import path from 'path';
import { expect, type Page } from '@playwright/test';
import { test } from './harness';

const FIXTURES = path.join(__dirname, 'fixtures/live');
const FIRST = 1_766_900_000;
const PIECES = 20;
const PIECE_SECONDS = 2;
const LISTED = 6;
/** As contentTypeFor in apps/api-videos/src/lib/live/edge.ts */
const TYPES: Record<string, string> = { '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t', '.m4s': 'video/mp4', '.mp4': 'video/mp4' };
const FORMATS = [
  { format: 'ts', extension: 'ts', what: 'MPEG-TS pieces' },
  { format: 'fmp4', extension: 'm4s', what: 'fragmented MP4 pieces of the old settings' },
] as const;
type Format = (typeof FORMATS)[number];

/** The encoder's list: the pieces `from` to `to`, and an end when it is the recording. */
function mediaPlaylist({ format, extension }: Format, from: number, to: number, recording: boolean): string {
  const lines = ['#EXTM3U', `#EXT-X-VERSION:${format === 'ts' ? 6 : 7}`, `#EXT-X-TARGETDURATION:${PIECE_SECONDS}`, `#EXT-X-MEDIA-SEQUENCE:${recording ? 0 : FIRST + from}`, '#EXT-X-INDEPENDENT-SEGMENTS'];
  if (recording) lines.splice(2, 0, '#EXT-X-PLAYLIST-TYPE:VOD');
  if (format === 'fmp4') lines.push('#EXT-X-MAP:URI="fmp4/init.mp4"');
  for (let n = from; n < to; n++) lines.push(`#EXTINF:${PIECE_SECONDS}.0,`, `${format}/seg_${FIRST + n}.${extension}`);
  if (recording) lines.push('#EXT-X-ENDLIST');
  return `${lines.join('\n')}\n`;
}

/** Answers /__player-fixtures/live/…; a live stream has one more piece every two seconds, from the first request on. */
async function serve(page: Page, of: Format) {
  const asked = new Set<string>();
  let began = 0;
  await page.route('**/__player-fixtures/live/**', async (route) => {
    const file = new URL(route.request().url()).pathname.split('/__player-fixtures/live/')[1];
    const answer = (body: string | Buffer) => route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'content-type': TYPES[path.extname(file)], 'cache-control': file.endsWith('.m3u8') ? 'no-store' : 'public, max-age=31536000, immutable' }, body });
    if (file === 'master.m3u8' || file === 'vod.m3u8') {
      return answer(`#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=320x180,CODECS="avc1.4d400d,mp4a.40.2"\n${file === 'vod.m3u8' ? 'recording' : 'index'}.m3u8\n`);
    }
    if (file === 'recording.m3u8') return answer(mediaPlaylist(of, 0, PIECES, true));
    if (file === 'index.m3u8') {
      began ||= Date.now();
      const to = Math.min(PIECES, LISTED + Math.floor((Date.now() - began) / (PIECE_SECONDS * 1000)));
      return answer(mediaPlaylist(of, to - LISTED, to, false));
    }
    const stored = path.join(FIXTURES, file);
    if (!stored.startsWith(FIXTURES) || !fs.existsSync(stored)) return route.fulfill({ status: 404, body: '' });
    asked.add(file);
    return answer(fs.readFileSync(stored));
  });
  return asked;
}

async function open(page: Page, playlist: string) {
  await page.context().addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: new URL(process.env.PLAYER_BASE_URL || `http://localhost:${process.env.PLAYER_PORT || 3101}`).origin }]);
  await page.goto(`/en/dev/player?live=${playlist}`);
  const video = page.locator('.video-js video').first();
  await expect(video).toBeAttached({ timeout: 60_000 });
  const look = () => video.evaluate((v: HTMLVideoElement) => ({ time: v.currentTime, width: v.videoWidth, height: v.videoHeight, error: v.error?.message ?? null, ready: v.readyState }));
  return { video, look };
}

for (const of of FORMATS) {
  test(`a live stream of ${of.what} plays on, piece after piece`, async ({ page }) => {
    const asked = await serve(page, of);
    const { look } = await open(page, 'master.m3u8');
    await expect.poll(async () => (await look()).time, { message: 'the stream starts', timeout: 45_000 }).toBeGreaterThan(0);
    const { time } = await look();
    // More than the pieces the list began with hold from there: new ones are fetched and joined
    await expect.poll(async () => (await look()).time, { message: 'the stream plays on', timeout: 45_000 }).toBeGreaterThan(time + 4 * PIECE_SECONDS);
    expect(await look()).toMatchObject({ width: 320, height: 180, error: null });
    await expect(page.locator('.video-js').first()).not.toHaveClass(/vjs-error/);
    expect([...asked].filter((file) => file.includes('seg_')).length).toBeGreaterThan(4);
  });

  test(`the recording of ${of.what} plays, also from the middle`, async ({ page }) => {
    await serve(page, of);
    const { video, look } = await open(page, 'vod.m3u8');
    await expect.poll(async () => (await look()).time, { message: 'the recording starts', timeout: 45_000 }).toBeGreaterThan(2 * PIECE_SECONDS + 0.5);
    expect(await video.evaluate((v: HTMLVideoElement) => v.duration)).toBeCloseTo(PIECES * PIECE_SECONDS, 0);
    await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 25; });
    await expect.poll(async () => (await look()).time, { message: 'it plays on from where it was moved to', timeout: 45_000 }).toBeGreaterThan(28);
    expect(await look()).toMatchObject({ width: 320, height: 180, error: null });
    await expect(page.locator('.video-js').first()).not.toHaveClass(/vjs-error/);
  });
}
