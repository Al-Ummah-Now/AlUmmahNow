/**
 * How far the reported time is from the true one: a made-up talk whose sentences start at known times, and pictures
 * that change at known times, through the transcoder's own extraction and the check's own code.
 *
 *   node eval/timing.mjs --live --max-calls 7 --max-usd 0.04 --out <dir>     needs espeak-ng and ffmpeg
 *   node eval/timing.mjs --plan --minutes 12 --out <dir>                      tones for speech, no model
 */
import { execFile, execFileSync } from 'node:child_process';
import { createWriteStream, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { AUDIO_CHUNK_SECONDS, audioArgs, frameInterval, framesArgs, frameTimes, manifestFor } from '../../media/container/review.mjs';
import { asking, assertAllowed, counted, here, limits, live, load, modules, option, root, say, totalLine } from './client.mjs';

assertAllowed();
limits();
const run = promisify(execFile);
const out = resolve(option('out', join(tmpdir(), 'review-timing')));
for (const d of ['audio', 'frames', 'lines']) mkdirSync(join(out, d), { recursive: true });
const minutes = Number(option('minutes', 64));
const RATE = 22_050;

let seed = 11;
const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (list) => list[Math.floor(random() * list.length)];
const WHO = ['The old farmer', 'My youngest cousin', 'The tired traveller', 'A friendly baker', 'The village teacher', 'Our quiet neighbour', 'The clever carpenter', 'A patient fisherman', 'The new librarian', 'His elder brother', 'The market trader', 'A young shepherd'];
const DID = ['carried', 'painted', 'repaired', 'borrowed', 'discovered', 'counted', 'delivered', 'protected', 'collected', 'measured'];
const WHAT = ['wooden chairs', 'golden lanterns', 'heavy blankets', 'fresh oranges', 'broken clocks', 'small baskets', 'woollen carpets', 'copper kettles', 'printed maps', 'garden tools', 'glass bottles', 'leather saddles'];
const WHERE = ['near the harbour', 'behind the school', 'beside the river', 'under the bridge', 'across the valley', 'inside the courtyard', 'above the bakery', 'around the fountain', 'outside the station', 'along the mountain road'];
const WHEN = ['before sunrise', 'after lunch', 'during the storm', 'last winter', 'every Thursday', 'in early spring', 'at midnight', 'on market day'];

/** 16-bit samples of a WAV, without the silence before and after. */
function voiced(wav) {
  const start = wav.indexOf('data') + 8;
  const samples = new Int16Array(wav.buffer.slice(wav.byteOffset + start, wav.byteOffset + start + Math.floor((wav.length - start) / 2) * 2));
  const loud = (x) => Math.abs(x) > 300;
  const from = samples.findIndex(loud);
  const to = samples.findLastIndex(loud);
  return samples.slice(Math.max(0, from), to + 1);
}
async function speak(text, i) {
  if (!live) return Int16Array.from({ length: Math.round(RATE * (text.length / 15)) }, (_, k) => 8000 * Math.sin((k * 2 * Math.PI * 300) / RATE));
  const file = join(out, 'lines', `${i}.wav`);
  await run('espeak-ng', ['-v', i % 2 ? 'en-gb' : 'en-us', '-s', '150', '-w', file, text]);
  return voiced(readFileSync(file));
}

// --- The talk -------------------------------------------------------------------------------------------------------

const phrases = [];
const talk = createWriteStream(join(out, 'talk.pcm'));
let samples = 0;
const add = (part) => {
  talk.write(Buffer.from(part.buffer, part.byteOffset, part.byteLength));
  samples += part.length;
};
const said = new Set();
while (samples < minutes * 60 * RATE) {
  let text;
  do text = `${pick(WHO)} ${pick(DID)} ${pick(WHAT)} ${pick(WHERE)} ${pick(WHEN)}.`;
  while (said.has(text));
  said.add(text);
  const part = await speak(text, phrases.length);
  const startMs = (samples / RATE) * 1000;
  add(part);
  phrases.push({ text, startMs, endMs: (samples / RATE) * 1000 });
  add(new Int16Array(Math.round(RATE * (0.3 + random() * 1.5))));
}
await new Promise((done) => talk.end(done));
const seconds = samples / RATE;

// --- The pictures: a new colour at each time, on a scene that is never still --------------------------------------------

const COLOURS = [[200, 40, 40], [40, 160, 60], [50, 80, 200], [220, 180, 40], [150, 60, 170], [40, 170, 180]];
const scenes = [];
for (let at = 0; at < seconds; at += Math.round((9 + random() * 40) * 25) / 25) scenes.push({ at, colour: COLOURS[scenes.length % COLOURS.length] });
const list = scenes.map((s, i) => {
  const file = join(out, `c${i % COLOURS.length}.mkv`);
  return { file, length: (scenes[i + 1]?.at ?? seconds) - s.at };
});
for (const [i, [r, g, b]] of COLOURS.entries()) {
  const hex = [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=0x${hex}:s=320x180:r=25:d=60`, '-f', 'lavfi', '-i', 'color=white:s=40x40:r=25:d=60', '-filter_complex', "overlay=x='mod(t*40,280)':y=70", '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '1', '-pix_fmt', 'yuv420p', join(out, `c${i}.mkv`)]);
}
writeFileSync(join(out, 'scenes.txt'), list.map((s) => `file '${s.file}'\ninpoint 0\noutpoint ${s.length.toFixed(3)}`).join('\n'));
const video = join(out, 'talk.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', join(out, 'scenes.txt'), '-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', join(out, 'talk.pcm'), '-map', '0:v', '-map', '1:a', '-fps_mode', 'cfr', '-r', '25', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k', video]);

// --- What the transcoder makes of it ------------------------------------------------------------------------------------

const { interval } = frameInterval(seconds, { frameIntervalSeconds: 2, maxFrames: 1200 });
const extracted = await run('ffmpeg', framesArgs({ input: video, out: join(out, 'frames'), interval, sceneThreshold: 0.3 }), { maxBuffer: 1 << 28 });
await run('ffmpeg', audioArgs({ input: video, out: join(out, 'audio') }), { maxBuffer: 1 << 28 });
const files = (dir, ending) => readdirSync(join(out, dir)).filter((f) => f.endsWith(ending)).sort();
const times = frameTimes(extracted.stderr.split('\n'));
const frames = files('frames', '.jpg').map((file, i) => ({ file, atMs: times[i] }));
const chunks = files('audio', '.mp3');
const manifest = manifestFor({ videoId: 'v', rev: 'r', prefix: '', durationSeconds: seconds, frames, audioCount: chunks.length, capped: false, now: 'x' });

const sharp = load('sharp');
const trueScene = (ms) => scenes.findLastIndex((s) => s.at * 1000 <= ms + 20);
let wrongScene = 0;
const seen = new Map();
for (const [i, f] of frames.entries()) {
  const { data } = await sharp(join(out, 'frames', f.file)).extract({ left: 4, top: 4, width: 8, height: 8 }).resize(1, 1).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const near = COLOURS.map((c) => Math.hypot(c[0] - data[0], c[1] - data[1], c[2] - data[2]));
  const scene = trueScene(manifest.frames[i].atMs);
  if (near.indexOf(Math.min(...near)) !== scene % COLOURS.length) wrongScene++;
  if (!seen.has(scene)) seen.set(scene, manifest.frames[i].atMs - scenes[scene].at * 1000);
}

// --- What is reported ---------------------------------------------------------------------------------------------------

const bundle = join(out, 'timing.cjs');
load('esbuild').buildSync({ entryPoints: [join(here, 'timing.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'error', nodePaths: [modules], external: ['node:*', 'cloudflare:*'], logOverride: { 'empty-import-meta': 'silent' }, alias: Object.fromEntries(['logger', 'shared-types', 'tenancy'].map((p) => [`@al-ummah/${p}`, join(root, 'packages', p, 'src')])) });
const { transcribe, locate } = createRequire(import.meta.url)(bundle);
/** As the model would answer if it heard everything, with the time of each word a little off */
const perfect = async (_model, input, tag) => {
  const from = Number(tag) * AUDIO_CHUNK_SECONDS * 1000;
  const here = phrases.filter((p) => p.startMs >= from && p.endMs < from + AUDIO_CHUNK_SECONDS * 1000);
  return {
    segments: here.map((p) => {
      const words = p.text.split(' ');
      const step = (p.endMs - p.startMs) / words.length;
      const at = (i) => (p.startMs - from + i * step) / 1000 + 0.1;
      return { start: at(0), end: at(words.length), text: p.text, words: words.map((word, i) => ({ word, start: at(i), end: at(i + 1) })) };
    }),
  };
};
const { ai, total } = counted(live ? asking() : perfect);
const audio = manifest.audio.map((a, i) => ({ base64: readFileSync(join(out, 'audio', chunks[i])).toString('base64'), startMs: a.startMs, durationMs: a.endMs - a.startMs }));
let nth = 0;
const transcript = await transcribe({ run: (model, input) => ai(String(nth++)).run(model, input) }, audio);

const summary = (errors) => {
  const sorted = errors.map(Math.abs).sort((a, b) => a - b);
  const at = (share) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? NaN);
  return { measured: sorted.length, typicalMs: at(0.5), most95Ms: at(0.95), largestMs: at(1), within1s: sorted.filter((e) => e <= 1000).length };
};
const results = { minutes: Math.round(seconds / 60), sentences: phrases.length, chunks: chunks.length, total };
for (const [name, words] of [['words', true], ['spread', false]]) {
  const found = await locate(transcript, phrases, words);
  const errors = found.flatMap((f, i) => (f ? [{ i, ms: f.startMs - phrases[i].startMs, approx: f.approx }] : []));
  const part = (keep) => summary(errors.filter(keep).map((e) => e.ms));
  const border = (e) => Math.abs(((phrases[e.i].startMs / 1000 + AUDIO_CHUNK_SECONDS / 2) % AUDIO_CHUNK_SECONDS) - AUDIO_CHUNK_SECONDS / 2) < 30;
  results[name] = { all: part(() => true), after47min: part((e) => phrases[e.i].startMs > 47 * 60_000), nearBorder: part(border), marked_near: errors.filter((e) => e.approx).length, notFound: phrases.length - errors.length, worst: errors.sort((a, b) => Math.abs(b.ms) - Math.abs(a.ms)).slice(0, 5).map((e) => ({ atSecond: Math.round(phrases[e.i].startMs / 1000), offMs: Math.round(e.ms) })) };
}
const firsts = [...seen.values()];
results.pictures = { frames: frames.length, interval, scenes: scenes.length, scenesWithoutPicture: scenes.length - seen.size, wrongScene, firstPictureAfterChange: summary(firsts) };
mkdirSync(join(out, 'share'), { recursive: true });
// Made-up speech: kept, so that a question about the numbers needs no second run
writeFileSync(join(out, 'share/transcript.json'), JSON.stringify({ phrases, transcript }));
writeFileSync(join(out, 'share/timing.json'), JSON.stringify(results, null, 1));
say(JSON.stringify(results, null, 1));
say(`Used ${totalLine(total)}`);
