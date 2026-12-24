/** `node play.mjs <playlist url> <seconds> [start at]`: plays it with the site's player library (video.js) in headless Chrome. */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

const [url, seconds, from] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4] ?? 0)];
const need = createRequire(new URL('../../../apps/web/package.json', import.meta.url));
const { chromium } = need('@playwright/test');
// Not video.min.js: the site's patch (patches/video.js@*.patch) is in the readable builds, which the site bundles
const library = readFileSync(need.resolve('video.js/dist/video.js'), 'utf8');
const site = createServer((_q, r) => r.setHeader('content-type', 'text/html').end('<video id=v class=video-js muted playsinline></video>'));
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
try {
	const page = await browser.newPage();
	await page.goto(`http://127.0.0.1:${site.address().port}/`);
	page.on('console', (m) => console.error(m.text()));
	page.on('requestfailed', (q) => console.error(`${q.url()} ${q.failure()?.errorText}`));
	await page.addScriptTag({ content: library });
	const seen = await page.evaluate(
		async ([src, secs, start]) => {
			const errors = [];
			const sizes = [];
			const player = window.videojs('v', { html5: { vhs: { overrideNative: true }, nativeAudioTracks: false, nativeVideoTracks: false } });
			player.on('error', () => errors.push(player.error()?.message ?? 'error'));
			const v = document.querySelector('video');
			v.addEventListener('resize', () => sizes.push(`${v.videoWidth}x${v.videoHeight}`));
			player.src({ src, type: 'application/x-mpegURL' });
			if (start) player.one('loadedmetadata', () => player.currentTime(start));
			await Promise.race([player.play(), new Promise((r) => setTimeout(r, 10_000))]).catch((e) => errors.push(String(e)));
			let moved = 0;
			let last = v.currentTime;
			for (const end = performance.now() + secs * 1000; performance.now() < end && !v.ended; ) {
				await new Promise((r) => setTimeout(r, 200));
				if (v.currentTime > last) moved += Math.min(v.currentTime - last, 1);
				last = v.currentTime;
			}
			return { moved, at: v.currentTime, duration: Number.isFinite(v.duration) ? v.duration : 0, ended: v.ended, sizes, frames: v.getVideoPlaybackQuality().totalVideoFrames, errors };
		},
		[url, seconds, from]
	);
	console.log(JSON.stringify(seen));
} finally {
	await browser.close();
	site.close();
}
