// Stand in for the Worker's network for audio-package jobs: every *.internal request goes to the
// test's HTTP server (TEST_WORKER_URL) with its host in x-internal-host, where the test applies
// the Worker's own key rules. FFmpeg, FFprobe and the job server run as they do in the container.
import process from 'node:process';
import { URL } from 'node:url';

const workerUrl = process.env.TEST_WORKER_URL;
const fetchLoopback = globalThis.fetch;

globalThis.fetch = async (input, init = {}) => {
	const url = new URL(input);
	if (!url.hostname.endsWith('.internal')) return fetchLoopback(input, init);
	const to = new URL(`${url.pathname}${url.search}`, workerUrl);
	return fetchLoopback(to, { ...init, headers: { ...(init.headers ?? {}), 'x-internal-host': url.hostname } });
};

// Hold the first post-build cleanup until the test releases it. Patch before server.mjs imports rm.
if (process.env.TEST_HOLD_PACKAGE_CLEANUP) {
	const { syncBuiltinESMExports } = await import('node:module');
	const promises = (await import('node:fs/promises')).default;
	const originalRm = promises.rm;
	let packageRemovals = 0;
	promises.rm = async (path, options) => {
		if (String(path).endsWith('/audio-package') && ++packageRemovals === 2) {
			process.send('cleanup-held');
			await new Promise((resolve) => process.once('message', resolve));
		}
		return originalRm(path, options);
	};
	syncBuiltinESMExports();
}
