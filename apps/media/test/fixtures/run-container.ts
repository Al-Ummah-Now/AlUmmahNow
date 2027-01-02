/** A container's life in a test: the job server with real FFmpeg, its Worker played by container-worker.mjs. */
import assert from 'node:assert/strict';
import { type ChildProcess, fork } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export interface Message {
	event: { type: 'progress' | 'ready' | 'failed'; error?: string; fatal?: boolean; saved?: number; onePass?: boolean; result?: { bytes: number; objects: number }; failure?: { stopReason?: string } };
	uploadedKeys: string[];
	work: { put: string[]; got: string[] };
	remoteReads: number;
	rendition: { reads: number };
	multipart: { completed: string[]; parts: number; aborted: number; open: number };
}
export interface Run {
	last: Message | null;
	code: number | null;
	log: string;
	/** A helper (`help`): what it said when it had no more to do, and what it saved */
	left?: { error?: string };
	helped?: string[];
	answer?: { status: number; body: { error: string; fatal?: boolean; status?: string; mp4: { bytes: number } } };
}

const PREFIX = 'priv/test/abcd';
export interface ContainerOptions {
	env?: Record<string, string>;
	onePass?: boolean;
	/** More of the job (POST /jobs), or another request than a job: its answer ends the container */
	job?: Record<string, unknown>;
	request?: { path: string; body: unknown };
	/** The request only begins the work: asked again until it is over */
	asked?: boolean;
	/** A helper of a long encode: what POST /windows gets */
	help?: { key: string; spec: unknown };
	/** The folder of finished work, when it is another container's */
	saved?: string;
	signal?: NodeJS.Signals;
	stop?: (m: Message) => boolean;
	/** Stops it once this many parts of its uploads were taken */
	stopAtPart?: number;
	/** Sees the process while it runs */
	onStart?: (server: ChildProcess) => void;
}

/**
 * A container ends with every process in it. Here FFmpeg outlives a killed server for a moment and goes on
 * writing to the disk the next life clears, so what is left of the server's process group goes too.
 */
async function endGroup(pid: number): Promise<void> {
	for (let tries = 0; tries < 200; tries++) {
		try {
			process.kill(-pid, 'SIGKILL');
		} catch (error) {
			// Anything else: they are ending (macOS answers EPERM for one not yet collected)
			if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
		}
		await sleep(25);
	}
	throw new Error(`processes of container ${pid} are still there`);
}

/** One container life: until its last event, or until `stop` ends it at the first progress it says yes to. */
export async function runContainer(dir: string, name: string, source: string, o: ContainerOptions = {}): Promise<Run> {
	const server = fork(fileURLToPath(new URL('../../container/server.mjs', import.meta.url)), [], {
		execArgv: ['--import', fileURLToPath(new URL('./container-worker.mjs', import.meta.url))],
		env: {
			...process.env,
			TEST_SOURCE: join(dir, source),
			TEST_WORK: join(dir, `${o.saved ?? name}-saved`),
			TEST_OUT: join(dir, `${name}-out`),
			TEST_PREFIX: PREFIX,
			...(o.stopAtPart ? { TEST_PARTS: '1' } : {}),
			TRANSCODER_PORT: '0',
			TRANSCODER_WORK_DIR: join(dir, `${name}-disk`),
			TRANSCODER_WINDOW_SECONDS: '6',
			TRANSCODER_WINDOWED_FROM: '12',
			...o.env,
		},
		silent: true,
		// Its own process group (endGroup)
		detached: true,
	});
	let log = '';
	let answer: Run['answer'];
	let last: Message | null = null;
	let stopped = false;
	let left: Run['left'];
	let helped: string[] | undefined;
	const closed = once(server, 'close') as Promise<[number | null]>;
	server.stderr!.on('data', (data) => { log += String(data); });
	o.onStart?.(server);
	server.on('message', (message: Message & { part?: number; left?: Run['left'] }) => {
		if (message.left) {
			left = message.left;
			helped = message.work.put;
			server.kill('SIGTERM');
			return;
		}
		if (message.part !== undefined) {
			if (!stopped && message.part === o.stopAtPart) {
				stopped = true;
				server.kill(o.signal);
			}
			return;
		}
		if (message.event.type !== 'progress') {
			last = message;
			// Its own container is stopped by the Worker once the job is over
			if (!stopped) server.kill('SIGTERM');
		} else if (!stopped && o.stop?.(message)) {
			stopped = true;
			server.kill(o.signal);
		}
	});
	try {
		const port = await new Promise<number>((resolve, reject) => {
			server.stdout!.on('data', (data) => {
				log += String(data);
				const found = /"msg":"listening".*?"port":(\d+)/.exec(log)?.[1];
				if (found) resolve(Number(found));
			});
			void closed.then(() => reject(new Error(log)));
		});
		if (o.request) {
			const res = await fetch(`http://127.0.0.1:${port}${o.request.path}`, { method: 'POST', body: JSON.stringify(o.request.body) });
			answer = { status: res.status, body: (await res.json()) as NonNullable<Run['answer']>['body'] };
			while (o.asked && (answer.body.status ?? '') === 'running') {
				await sleep(50);
				answer = { status: res.status, body: (await (await fetch(`http://127.0.0.1:${port}${o.request.path}`)).json()) as NonNullable<Run['answer']>['body'] };
			}
			server.kill('SIGKILL');
			await closed;
			await endGroup(server.pid!);
			return { last, code: null, log, answer };
		}
		const res = await fetch(`http://127.0.0.1:${port}/${o.help ? 'windows' : 'jobs'}`, { method: 'POST', body: JSON.stringify(o.help ? { jobId: 'resume-job', ...o.help } : { jobId: 'resume-job', prefix: PREFIX, ...(o.onePass ? { onePass: true } : {}), ...o.job }) });
		assert.equal(res.status, 202);
		await res.body?.cancel();
	} catch (error) {
		server.kill('SIGKILL');
		if (server.pid) await endGroup(server.pid);
		throw error;
	}
	const [code] = await closed;
	await endGroup(server.pid!);
	return { last, code, log, ...(left ? { left, helped } : {}) };
}
