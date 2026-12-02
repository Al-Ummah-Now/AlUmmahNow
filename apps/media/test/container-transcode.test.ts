import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, copyFileSync, mkdtempSync, rmSync, statSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

interface Completion {
	event: {
		type: 'ready' | 'failed';
		jobId: string;
		result?: { bytes: number; source: { bytes: number }; timings: Record<string, number> };
		error?: string;
		fatal?: boolean;
		failure?: { stage: string };
	};
	uploadedBytes: number;
	remoteReads: number;
	localDownloads: number;
}

it('reports completion of real FFmpeg jobs through the container server', { timeout: 90_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'media-container-job-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const clip = join(dir, 'clip.mp4');
	try {
		execFileSync('ffmpeg', [
			'-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24',
			'-t', '2', '-c:v', 'libx264', '-movflags', '+faststart', clip,
		]);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !process.env.CI) return t.skip('ffmpeg is unavailable');
		throw error;
	}

	for (const mode of ['downloaded', 'remote', 'fail_after_sha', 'missing'] as const) {
		await t.test(mode, { timeout: 40_000 }, async (subtest) => {
			const source = join(dir, `${mode}.mp4`);
			copyFileSync(clip, source);
			const remote = mode === 'remote' || mode === 'fail_after_sha';
			if (remote) {
				// A sparse MP4 free box crosses the real 5 GiB threshold without storing a large clip.
				const size = 5n * 1024n ** 3n;
				const header = Buffer.alloc(16);
				header.writeUInt32BE(1);
				header.write('free', 4);
				header.writeBigUInt64BE(size, 8);
				const clipBytes = statSync(source).size;
				appendFileSync(source, header);
				truncateSync(source, clipBytes + Number(size));
			}

			const server = fork(fileURLToPath(new URL('../container/server.mjs', import.meta.url)), [], {
				execArgv: ['--import', fileURLToPath(new URL('./fixtures/container-worker.mjs', import.meta.url))],
				env: {
					...process.env,
					TEST_SOURCE: source,
					TEST_MISSING_ORIGINAL: mode === 'missing' ? '1' : '0',
					TEST_FAIL_ORIGINAL_AFTER_SHA: mode === 'fail_after_sha' ? '1' : '0',
					TRANSCODER_ORIGINAL_BACKOFF_MS: '1',
					TRANSCODER_PORT: '0',
					TRANSCODER_WORK_DIR: join(dir, mode),
				},
				silent: true,
			});
			const closed = once(server, 'close');
			subtest.after(async () => {
				server.kill();
				await closed;
			});
			let stdout = '';
			let stderr = '';
			const listening = new Promise<number>((resolve) => {
				server.stdout!.on('data', (data) => {
					stdout += String(data);
					const port = /"msg":"listening".*?"port":(\d+)/.exec(stdout)?.[1];
					if (port) resolve(Number(port));
				});
				server.stderr!.on('data', (data) => { stderr += String(data); });
			});
			const exited = closed.then(([code]) => {
				throw new Error(`container exited ${code} before emitting a job result\n${stderr}\n${stdout}`);
			});
			const completed = once(server, 'message').then(([message]) => message as Completion);
			const { signal } = subtest;
			const base = `http://127.0.0.1:${await Promise.race([listening, exited])}`;
			const res = await fetch(`${base}/jobs`, {
				method: 'POST', signal,
				body: JSON.stringify({ jobId: 'test-job', prefix: 'priv/test/abcd' }),
			});
			assert.equal(res.status, 202);
			await res.body?.cancel();

			const { event, uploadedBytes, remoteReads, localDownloads } = await Promise.race([completed, exited]);
			assert.equal(event.jobId, 'test-job');
			const status = await (await fetch(`${base}/status`, { signal })).json() as {
				status: string;
				result?: Completion['event']['result'];
				failedEvent?: Completion['event'];
			};
			if (mode === 'missing') {
				assert.equal(event.type, 'failed', JSON.stringify(event));
				assert.equal(event.error, 'source_missing');
				assert.equal(event.fatal, true);
				assert.equal(event.failure?.stage, 'fetch_source');
				assert.equal(status.status, 'failed');
				assert.deepEqual(status.failedEvent, event);
				return;
			}
			if (mode === 'fail_after_sha') {
				assert.equal(event.type, 'failed', JSON.stringify(event));
				assert.match(event.error ?? '', /^source_read_failed:/);
				assert.equal(event.fatal, false);
				assert.equal(event.failure?.stage, 'probe');
				return;
			}

			assert.equal(event.type, 'ready', event.error);
			assert.ok(event.result);
			assert.ok(uploadedBytes > 0);
			assert.equal(event.result.bytes, uploadedBytes);
			assert.equal(event.result.source.bytes, statSync(source).size);
			for (const key of ['downloadMs', 'transcodeMs', 'uploadMs', 'totalMs']) {
				const timing = event.result.timings[key];
				assert.ok(typeof timing === 'number' && Number.isFinite(timing) && timing >= 0, `${key}: ${timing}`);
			}
			assert.ok(event.result.timings.totalMs! > 0);
			assert.equal(remoteReads > 0, remote, 'large originals use the ranged source route');
			assert.equal(localDownloads, remote ? 0 : 1);
			assert.equal(status.status, 'ready');
			assert.deepEqual(status.result, event.result);
		});
	}
});
