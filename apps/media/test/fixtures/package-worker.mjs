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
