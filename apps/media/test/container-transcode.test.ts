import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, rmSync, statSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

it('completes a real FFmpeg transcode from a ranged original and keeps its result', { timeout: 120_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'media-transcode-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const source = join(dir, 'source.mp4');
	try {
		execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24', '-t', '3', '-c:v', 'libx264', '-movflags', '+faststart', source]);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !process.env.CI) return t.skip('ffmpeg is unavailable');
		throw error;
	}
	// Optional local coverage of the >=5 GiB seek path, with a sparse free box after the media.
	if (process.env.TEST_LARGE_ORIGINAL === '1') {
		const header = Buffer.alloc(16);
		header.writeUInt32BE(1);
		header.write('free', 4);
		header.writeBigUInt64BE(5n * 1024n ** 3n, 8);
		const originalSize = statSync(source).size;
		appendFileSync(source, header);
		truncateSync(source, originalSize + Number(header.readBigUInt64BE(8)));
	}
	const child = spawn(process.execPath, ['--input-type=module', '-e', `
		import assert from 'node:assert/strict';
		import { createReadStream, statSync } from 'node:fs';
		import { Readable } from 'node:stream';
		const source = process.env.TEST_SOURCE;
		const size = statSync(source).size;
		const local = globalThis.fetch;
		let ready;
		let uploaded = 0;
		let missing = false;
		globalThis.fetch = async (input, init) => {
			const url = new URL(input);
			if (url.hostname === 'source.internal') {
				const [, from, to] = /^bytes=(\\d+)-(\\d+)$/.exec(init.headers.range);
				if (missing) return new Response('source_missing', { status: 404 });
				const end = Math.min(Number(to), size - 1);
				const body = Readable.toWeb(createReadStream(source, { start: Number(from), end, signal: init.signal }));
				return new Response(body, {
					status: 206, headers: {
						'content-range': 'bytes ' + from + '-' + end + '/' + size,
						'x-media-source': 'original',
						'x-original-upload': 'kept-source',
					},
				});
			}
			if (url.hostname === 'media.internal') {
				uploaded += (await new Response(init.body).arrayBuffer()).byteLength;
				return new Response(null, { status: 201 });
			}
			if (url.hostname === 'control.internal') {
				const event = JSON.parse(init.body);
				if (event.type === 'ready' || event.type === 'failed') ready = event;
				return new Response(null, { status: 204 });
			}
			return local(input, init);
		};
		const write = process.stdout.write.bind(process.stdout);
		const listening = new Promise((resolve) => {
			process.stdout.write = (line) => {
				const parsed = JSON.parse(line);
				if (parsed.msg === 'listening') resolve(parsed.port);
				return write(line);
			};
		});
		await import('./container/server.mjs');
		const base = 'http://127.0.0.1:' + await listening;
		const res = await fetch(base + '/jobs', { method: 'POST', body: JSON.stringify({ jobId: 'regression', prefix: 'priv/test/abcd' }) });
		assert.equal(res.status, 202);
		const terminalEvent = async () => {
			for (let i = 0; !ready && i < 2500; i++) await new Promise((resolve) => setTimeout(resolve, 40));
			return ready;
		};
		await terminalEvent();
		assert.equal(ready?.type, 'ready', JSON.stringify(ready));
		assert.equal(ready.result.bytes, uploaded);
		assert.ok(uploaded > 0);
		assert.equal(ready.result.source.bytes, size);
		const status = await (await fetch(base + '/status')).json();
		assert.deepEqual(status.result, ready.result);

		missing = true;
		ready = undefined;
		const second = await fetch(base + '/jobs', { method: 'POST', body: JSON.stringify({ jobId: 'missing-file', prefix: 'priv/test/efgh' }) });
		assert.equal(second.status, 202);
		const failed = await terminalEvent();
		assert.equal(failed.error, 'source_missing');
		assert.equal(failed.fatal, true);
		assert.equal(failed.failure.stage, 'fetch_source');
		assert.deepEqual((await (await fetch(base + '/status')).json()).failedEvent, failed);
		process.exit(0);
	`], {
		cwd: new URL('..', import.meta.url),
		env: { ...process.env, TEST_SOURCE: source, TRANSCODER_PORT: '0', TRANSCODER_WORK_DIR: join(dir, 'work') },
	});
	t.after(() => child.kill());
	let output = '';
	child.stdout.on('data', (chunk) => { output += String(chunk); });
	child.stderr.on('data', (chunk) => { output += String(chunk); });
	const [code] = await once(child, 'close');
	assert.equal(code, 0, output);
});
