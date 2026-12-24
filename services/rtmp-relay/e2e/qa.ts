/**
 * The real thing on QA: an encoder → the relay's server → QA's live edge → the watch page in Chrome. By hand, from the
 * RTMP relay workflow (input "qa"); it needs a Linux machine with OBS, ffmpeg, xvfb, sudo iptables and Chrome.
 *
 *   QA_SEED_PASSWORD=… ENCODERS=ffmpeg,obs tsx qa.ts
 *
 * It streams as the seed creator, private, marked as a test, and deletes each stream. Stream keys are never printed.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve4 } from 'node:dns/promises';
import { chromium, type Page } from '@playwright/test';
import { loginOnPage } from '../../../apps/web/e2e/seed/seed-auth';
import { SEED_EMAIL_DOMAIN } from '../../../apps/web/e2e/seed/seed-config';
import { listOwnChannels } from '../../../apps/web/e2e/seed/seed-users';
import { ApiClient } from '../../../apps/web/e2e/seed/seed-api';
import { SCREEN, startDisplay, startObs } from './obs';

const WEB = 'https://videos.qa.alummahnow.net';
const api = new ApiClient('https://videos.api.qa.alummahnow.net');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mask = (secret: string) => process.env.GITHUB_ACTIONS && console.log(`::add-mask::${secret}`);
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

async function until<T>(what: string, ms: number, ok: () => Promise<T | null | undefined | false>): Promise<T> {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) {
		const v = await ok();
		if (v) return v;
	}
	throw new Error(`never within ${ms / 1000} s: ${what}`);
}
/** Runs a program to its end; `secret` never shows. */
const run = (cmd: string, args: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
	const p = spawn(cmd, args);
	let out = '';
	for (const s of [p.stdout, p.stderr]) s.on('data', (d) => (out += d));
	p.on('close', (code) => resolve({ code, out }));
});

type Encoder = { ended: Promise<number | null>; log(): string; stop(): Promise<void> };
/** ffmpeg with OBS's usual settings (x264 veryfast, 4500 kbit/s, key frame every 2 s), filming the same display. */
function startFfmpeg(display: string, server: string, key: string): Encoder {
	const p = spawn('ffmpeg', [
		'-hide_banner', '-loglevel', 'warning', '-f', 'x11grab', '-framerate', '30', '-video_size', SCREEN, '-i', display, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
		'-vf', 'scale=1280:720', '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
		'-b:v', '4500k', '-maxrate', '4500k', '-bufsize', '4500k', '-c:a', 'aac', '-b:a', '128k', '-f', 'flv', `${server}/${key}`,
	], { stdio: ['ignore', 'ignore', 'pipe'] });
	let log = '';
	p.stderr.on('data', (d) => (log += d));
	const ended = new Promise<number | null>((resolve) => p.on('exit', resolve));
	return { ended, log: () => log.replaceAll(key, '***'), stop: async () => void (p.kill('SIGINT'), await Promise.race([ended, sleep(5000)]), p.kill('SIGKILL')) };
}

/** When the picture on the watch page has this colour at the bottom right, where no window covers the display. */
async function shows(page: Page, colour: 'red' | 'blue', ms: number): Promise<number> {
	const at = await page.evaluate(async ([want, wait]) => {
		const c = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!;
		for (const end = Date.now() + Number(wait); Date.now() < end; await new Promise((r) => setTimeout(r, 40))) {
			const v = document.querySelector('video');
			if (!v?.videoWidth) continue;
			c.drawImage(v, v.videoWidth * 0.95, v.videoHeight * 0.95, 4, 4, 0, 0, 1, 1);
			const [r, , b] = c.getImageData(0, 0, 1, 1).data;
			if (want === 'red' ? r > 170 && b < 90 : b > 170 && r < 90) return Date.now();
		}
		return 0;
	}, [colour, ms] as const);
	assert.ok(at, `the watch page never turned ${colour}`);
	return at;
}

async function main() {
	const password = process.env.QA_SEED_PASSWORD;
	if (!password) throw new Error('QA_SEED_PASSWORD is required');
	const display = await startDisplay();
	const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
	const page = await browser.newPage();
	page.on('response', (r) => r.status() >= 400 && /live|hls|m3u8|m4s|mp4/.test(r.url()) && console.log(`${r.status()} ${r.url().split('?')[0]}`));
	const login = await loginOnPage(page, { issuerUrl: 'https://auth.qa.alummahnow.net', webUrl: WEB, clientId: 'e0de3c30-0304-4ac4-86d6-1e185dec0439' }, `qa-creator@${SEED_EMAIL_DOMAIN}`, password);
	if (!login.ok) throw new Error(`sign-in failed: ${login.reason}`);
	const token = login.session.accessToken;
	mask(token);
	const channel = (await listOwnChannels(api, login.session)).find((c) => !c.isDeleted);
	if (!channel) throw new Error('the seed creator has no channel');
	const auth = { token, channelId: channel.id };
	const report: string[] = [];
	const say = (line: string) => { console.log(line); report.push(line); };
	let failed = 0;

	for (const name of (process.env.ENCODERS || 'ffmpeg,obs').split(',')) {
		const made = await api.post<{ result: { stream: { id: string; provider?: string } } }>('/api/live-streams', { title: `RTMP relay test (${name})`, isPrivate: true, allowChat: false }, { ...auth, headers: { 'x-live-test': '1' } });
		const { id } = made.data.result.stream;
		const path = `/api/live-streams/${id}`;
		let encoder: Encoder | null = null;
		const blocked: string[] = [];
		const block = async (on: boolean) => {
			if (on) blocked.push(...(await resolve4('rtmp.qa.alummahnow.net')));
			for (const ip of on ? blocked : blocked.splice(0)) assert.equal((await run('sudo', ['iptables', on ? '-I' : '-D', 'OUTPUT', '-p', 'tcp', '-d', ip, '--dport', '443', '-j', 'REJECT', '--reject-with', 'tcp-reset'])).code, 0);
		};
		say(`\n### ${name}`);
		try {
			type State = { status?: string; vodUrl?: string | null };
			const state = async () => (await api.get<{ result: State }>(`${path}/state`, auth)).data.result;
			const start = (await api.post<{ result: { ingest: { protocol: string; url: string; streamKey: string } } }>(`${path}/start`, {}, auth)).data.result.ingest;
			mask(start.streamKey);
			assert.deepEqual([start.protocol, start.url], ['rtmp', 'rtmps://rtmp.qa.alummahnow.net/qa'], 'Studio shows the relay');
			const app = (await api.get<{ result: { ingest: { protocol: string; streamKey: string } } }>(`${path}/ingest?protocol=https-hls`, auth)).data.result.ingest;
			mask(app.streamKey);
			say(`- Studio gives \`${start.url}\` and a key; an app asking for https-hls still gets ${app.protocol}`);
			assert.equal(app.protocol, 'https-hls');

			const open = () => (name === 'obs' ? startObs : startFfmpeg)(display.name, start.url, start.streamKey);
			await display.colour('#ff0000');
			await page.goto(`${WEB}/en/live/${id}`);
			const began = Date.now();
			encoder = open();
			await until('the stream is live', 60_000, async () => (await state()).status === 'live');
			say(`- live in Studio ${seconds(Date.now() - began)} after the encoder starts`);
			const muted = () => page.evaluate(() => { const v = document.querySelector('video'); if (v) { v.muted = true; void v.play().catch(() => undefined); } });
			await until('the watch page has a player', 60_000, async () => (await muted(), page.evaluate(() => (document.querySelector('video')?.currentTime ?? 0) > 0)));
			say(`- playing on the open watch page ${seconds((await shows(page, 'red', 30_000)) - began)} after the encoder starts`);
			await sleep(8000);
			const flips = async (n: number) => {
				const took: number[] = [];
				for (let i = 0; i < n; i++) {
					const to = i % 2 ? 'red' : 'blue';
					const at = Date.now();
					await display.colour(to === 'red' ? '#ff0000' : '#0000ff');
					took.push((await shows(page, to, 60_000)) - at);
					await sleep(2500);
				}
				return took;
			};
			say(`- from the encoder's picture to the viewer's: ${(await flips(4)).map(seconds).join(', ')}`);

			// The creator's connection goes away for 6 s. OBS connects again by itself; for ffmpeg the test does.
			const cut = Date.now();
			await block(true);
			await sleep(6000);
			await block(false);
			if (name !== 'obs') {
				assert.notEqual(await encoder.ended, 0);
				encoder = open();
			}
			await display.colour('#00ff00');
			await sleep(1000);
			await display.colour('#0000ff');
			const back = await shows(page, 'blue', 90_000);
			say(`- connection cut for 6 s: the viewer sees the new picture ${seconds(back - cut)} after the cut, without reloading`);
			say(`- after it, from the encoder to the viewer: ${(await flips(3)).slice(1).map(seconds).join(', ')}`);

			const ending = Date.now();
			await api.post(`${path}/end`, {}, auth);
			if (name !== 'obs') {
				await Promise.race([encoder.ended, sleep(30_000).then(() => assert.fail('the encoder went on'))]);
				say(`- End stream stops the encoder after ${seconds(Date.now() - ending)}`);
			} else {
				const seen = encoder;
				await until('OBS notices', 40_000, async () => /disconnect|reconnect|stopp/i.test(seen.log().slice(-1500)));
				await sleep(6000);
			}
			const vod = await until('the recording', 60_000, async () => (await state()).vodUrl);
			const probe = await run('ffmpeg', ['-hide_banner', '-nostdin', '-xerror', '-loglevel', 'error', '-stats', '-i', vod, '-map', '0:v', '-map', '0:a?', '-f', 'null', '-']);
			assert.equal(probe.code, 0, 'the recording does not decode');
			say(`- the recording decodes from start to end: ${/time=(\S+)(?![\s\S]*time=)/.exec(probe.out)?.[1]}`);
			say('- **passed**');
		} catch (error) {
			failed++;
			say(`- **failed**: ${(error instanceof Error ? error.message : String(error)).slice(0, 600)}`);
			console.log(JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('video')].map((v) => {
				const c = new OffscreenCanvas(3, 3).getContext('2d')!;
				let pixels = '';
				try {
					c.drawImage(v, 0, 0, 3, 3);
					pixels = [0, 4, 8].map((i) => c.getImageData(i % 3, Math.floor(i / 3), 1, 1).data.slice(0, 3).join(' ')).join(' | ');
				} catch (e) {
					pixels = String(e);
				}
				return { size: `${v.videoWidth}x${v.videoHeight}`, at: v.currentTime, buffered: v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0, paused: v.paused, ready: v.readyState, error: v.error?.message, pixels, box: v.getBoundingClientRect().toJSON() };
			})).catch(String)));
			console.log(await page.evaluate(() => document.body.innerText.slice(0, 1500)).catch(String));
			await page.screenshot({ path: `${process.env.SHOTS || '.'}/${name}.png` }).catch(() => undefined);
		} finally {
			if (encoder) {
				await encoder.stop();
				console.log(`::group::${name} log\n${encoder.log().split('\n').filter((l) => name !== 'obs' || /stream|rtmp|error|warn|connect|x264|encod|skipped|lagged|OBS|xshm|scene/i.test(l)).slice(-90).join('\n')}\n::endgroup::`);
			}
			await block(false).catch(() => undefined);
			await api.request(path, { method: 'DELETE', ...auth, allowStatus: [404] });
			const left = await api.request(path, { ...auth, allowStatus: [404] });
			say(`- test stream deleted: ${left.status === 404 ? 'yes' : `no (${left.status})`}`);
		}
	}
	await browser.close();
	display.stop();
	if (process.env.GITHUB_STEP_SUMMARY) (await import('node:fs')).appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Live over RTMP on QA\n${report.join('\n')}\n`);
	process.exit(failed ? 1 : 0);
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
