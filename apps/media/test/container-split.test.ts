/** Real FFmpeg through several container servers: a long encode split between them is the one a single container writes. */
import assert from 'node:assert/strict';
import { execFile, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { claimWindow, helperGone, MAIN, openSplit, renewWindow, type SplitState, splitView, windowDone, windowFailed, windowLost } from '../src/split';
import { type ContainerOptions, type Run, runContainer } from './fixtures/run-container';

const exec = promisify(execFile);
let dir = '';
let missing = '';
let PATH = '';

/** The job's Durable Object for one encode: the real table over HTTP, with a helper started for each of `helpers`. */
class Table {
	state: SplitState | undefined;
	taken: { by: string; window: number }[] = [];
	helpers: Promise<Run>[] = [];
	processes = new Map<string, ChildProcess>();
	closed = 0;
	/** Runs before each answer; its Response goes out instead */
	before: (op: string, by: string, body: any) => { status: number } | void = () => undefined;
	private server!: Server;
	constructor(readonly name: string, private readonly count: number, private readonly env: Record<string, string> = {}) {}

	async listen() {
		this.server = createServer(async (req, res) => {
			let text = '';
			for await (const chunk of req) text += String(chunk);
			const [, by, op] = req.url!.split('/') as [string, string, string];
			const body = text ? JSON.parse(text) : {};
			const instead = this.before(op, by, body);
			const answer = instead ? null : this.answer(op, by, body);
			res.writeHead(instead?.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(answer ?? {}));
		});
		await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
		return this;
	}
	url = (by: string) => `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/${by}`;
	private answer(op: string, by: string, body: any): unknown {
		const now = Date.now();
		if (op === 'open') {
			this.state = openSplit(this.state, { jobId: 'resume-job', key: body.key, seconds: body.seconds }, now);
			if (!this.helpers.length) for (let i = 1; i <= this.count; i++) this.start(`h${i}`, body);
			return {};
		}
		if (op === 'claim') {
			const { state, claim } = claimWindow(this.state!, by, `take${String(this.taken.length).padStart(4, '0')}`, now);
			this.state = state;
			if ('window' in claim) this.taken.push({ by, window: claim.window });
			return claim;
		}
		if (op === 'tick') {
			const ok = body.mine.map((m: { window: number; take: string; at: number }) => {
				const r = renewWindow(this.state!, m.window, m.take, m.at, now);
				this.state = r.state;
				return r.ok;
			});
			return { ok, done: this.state!.windows.flatMap((w, i) => (w.state === 'done' ? [i] : [])), view: splitView(this.state!, now) };
		}
		if (op === 'done') this.state = windowDone(this.state!, body.window, body.take).state;
		if (op === 'failed') this.state = windowFailed(this.state!, body.window, body.take);
		if (op === 'lost') this.state = windowLost(this.state!, body.window);
		if (op === 'close') this.closed++;
		return {};
	}
	private start(by: string, { key, spec }: { key: string; spec: unknown }) {
		this.state!.helpers[by] = { since: Date.now(), seen: Date.now(), token: by };
		this.helpers.push(run(`${this.name}-${by}`, { help: { key, spec }, saved: this.name, onStart: (p) => this.processes.set(by, p), env: { ...this.env, TEST_SPLIT: this.url(by) } }));
	}
	/** A helper whose container the platform took */
	kill(by: string) {
		this.processes.get(by)!.kill('SIGKILL');
		this.state = helperGone(this.state!, by);
	}
	main = (o: ContainerOptions = {}) => run(this.name, { job: { split: true }, ...o, env: { TEST_SPLIT: this.url(MAIN), ...o.env } });
	async end() {
		const helpers = await Promise.allSettled(this.helpers);
		this.server.close();
		return helpers.map((h) => (h.status === 'fulfilled' ? h.value : null));
	}
}

const run = (name: string, o: ContainerOptions = {}) => runContainer(dir, name, 'long.mp4', { ...o, env: { PATH, TRANSCODER_SPLIT_TICK_MS: '100', TRANSCODER_WORK_BACKOFF_MS: '1', ...o.env } });
const at = (name: string) => join(dir, `${name}-out`, 'priv/test/abcd');
const files = (root: string, under = ''): string[] => readdirSync(join(root, under), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(root, join(under, e.name)) : [join(under, e.name)])).sort();
function sameFiles(name: string) {
	assert.deepEqual(files(at(name)), files(at('alone')));
	for (const f of files(at(name))) assert.ok(readFileSync(join(at(name), f)).equals(readFileSync(join(at('alone'), f))), `${f} is the same, byte for byte`);
}
const ready = (r: Run) => {
	assert.equal(r.last?.event.type, 'ready', r.log);
	assert.doesNotMatch(r.log, /"msg":"(mp4 skipped|thumbnail choices skipped|one pass)"/);
};
const windowsOf = (t: Table, by: (name: string) => boolean) => t.taken.filter((c) => by(c.by)).map((c) => c.window);

before(async () => {
	dir = mkdtempSync(join(tmpdir(), 'media-container-split-'));
	try {
		const ffmpeg = (await exec('which', ['ffmpeg'])).stdout.trim();
		// One x264 thread, so that bytes compare (fixtures/small-disk.ts)
		mkdirSync(join(dir, 'bin'));
		writeFileSync(join(dir, 'bin/ffmpeg'), `#!/bin/bash\nargs=(); for a in "$@"; do [ "$a" = -preset ] && args+=(-threads 1); args+=("$a"); done\nexec ${ffmpeg} "\${args[@]}"\n`);
		chmodSync(join(dir, 'bin/ffmpeg'), 0o755);
		PATH = `${join(dir, 'bin')}:${process.env.PATH}`;
		// Keyframes 10 s apart, so no window starts on one
		await exec(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25', '-f', 'lavfi', '-i', 'sine=1000:r=48000', '-t', '44', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '250', '-c:a', 'aac', join(dir, 'long.mp4')]);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || process.env.CI) throw error;
		missing = 'ffmpeg is unavailable';
		return;
	}
	ready(await run('alone'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe('a long encode on several containers', { timeout: 240_000 }, () => {
	it('writes what one container writes, encodes every window once, and never says less than before', async (t) => {
		if (missing) return t.skip(missing);
		const table = await new Table('shared', 2).listen();
		const progress: number[] = [];
		const main = await table.main({ stop: (m) => { progress.push((m.event as { progress?: number }).progress ?? 0); return false; }, env: { TRANSCODER_DISK_BYTES: '30000000', TRANSCODER_ROLLING_PART_BYTES: '400000' } });
		const helpers = await table.end();
		ready(main);
		sameFiles('shared');
		assert.deepEqual(table.taken.map((c) => c.window).sort(), [0, 1, 2, 3, 4, 5, 6]);
		assert.ok(windowsOf(table, (by) => by !== MAIN).length >= 2, JSON.stringify(table.taken));
		for (const h of helpers) assert.deepEqual(h!.left, {}, h!.log);
		assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
		assert.equal(table.closed, 1);
	});

	it('loses only the window of a helper that is killed', async (t) => {
		if (missing) return t.skip(missing);
		const table = await new Table('killed', 2).listen();
		let lost = -1;
		table.before = (op, by, body) => {
			if (op === 'tick' && by === 'h1' && lost < 0 && body.mine.length) {
				lost = body.mine[0].window;
				setImmediate(() => table.kill('h1'));
			}
		};
		const main = await table.main();
		await table.end();
		ready(main);
		sameFiles('killed');
		assert.ok(lost > 0);
		assert.deepEqual(table.taken.map((c) => c.window).sort(), [...Array(7).keys(), lost].sort());
	});

	it('goes on in one container when the table is gone, from what everyone saved', async (t) => {
		if (missing) return t.skip(missing);
		const table = await new Table('gone', 1).listen();
		table.before = () => ((table.state?.windows.filter((w) => w.state === 'done').length ?? 0) >= 3 ? { status: 500 } : undefined);
		const main = await table.main();
		await table.end();
		ready(main);
		assert.match(main.log, /"msg":"one container","jobId":"resume-job","reason":"split: /);
		assert.ok((main.log.match(/"msg":"window resumed"/g) ?? []).length >= 3);
		sameFiles('gone');
	});

	it('is gone on with by the next main container, while its helpers never stopped', async (t) => {
		if (missing) return t.skip(missing);
		const table = await new Table('stopped', 1).listen();
		const first = await table.main({ signal: 'SIGTERM', stop: (m) => (m.event.saved ?? 0) >= 2 });
		assert.equal(first.last?.event.error, 'container_restarted', first.log);
		const before = table.taken.length;
		const main = await table.main();
		await table.end();
		ready(main);
		sameFiles('stopped');
		assert.ok(before >= 2);
		assert.deepEqual(table.taken.map((c) => c.window).sort(), [0, 1, 2, 3, 4, 5, 6], 'nothing twice');
	});

	it('encodes a window again when what a helper saved of it cannot be used', async (t) => {
		if (missing) return t.skip(missing);
		const table = await new Table('bad', 1).listen();
		let bad = -1;
		table.before = (op, by, body) => {
			if (op !== 'done' || by === MAIN || bad >= 0) return;
			bad = body.window;
			rmSync(join(dir, 'bad-saved', `w${bad}-360p-${body.take}.mp4`));
		};
		const main = await table.main();
		await table.end();
		ready(main);
		sameFiles('bad');
		assert.equal(windowsOf(table, (by) => by === MAIN).filter((w) => w === bad).length, 1);
	});

	it('a helper that would encode it differently takes nothing', async (t) => {
		if (missing) return t.skip(missing);
		const table = await new Table('other', 1, { TRANSCODER_WINDOW_SECONDS: '6' }).listen();
		const start = table.before;
		table.before = (op, by, body) => {
			if (op === 'open') body.spec.sourceId = 'another';
			return start(op, by, body);
		};
		const main = await table.main();
		const [helper] = await table.end();
		ready(main);
		assert.equal(helper!.left?.error, 'this container would encode it differently');
		assert.deepEqual(windowsOf(table, (by) => by !== MAIN), []);
	});
});
