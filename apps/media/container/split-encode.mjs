// A long encode on several containers at once. The job's own container (`main`) encodes windows and joins all of
// them in order; its helpers (POST /windows) only encode. Which window is whose is decided by the job's Durable
// Object (split.internal, src/split.ts), and a finished one is handed over as it always was for a later attempt:
// saved under transcode-work/ (windowed-encode.mjs), its .json last. So a container that stops loses the window
// it was in, and whatever was saved is used by whoever goes on.
//
// A fault of the split itself (`error.split`: the table cannot be reached, say) is no fault of the encode: the
// caller goes on in this container alone, from what is saved.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { errorReason } from './errors.mjs';
import { encodeWindow, onePassInstead, savedWindow, unjoinable, windowFrames, windowNames } from './windowed-encode.mjs';
import { windowStart } from './windows.mjs';

/** The table is told this often that a window is still being encoded, and how far it is (src/split.ts SPLIT_LEASE_MS). */
const TICK_MS = 5000;
/** This many times in a row without an answer (each with its own retries) and the table counts as lost. */
const TICKS_LOST = 4;

/**
 * The table, as split.internal serves it to one container.
 * @typedef {{
 *   open(o: { key: string, seconds: number[], spec: object }): Promise<any>,
 *   claim(): Promise<{ window?: number, take?: string, wait?: boolean }>,
 *   tick(mine: { window: number, take: string, at: number }[]): Promise<{ ok: boolean[], done?: number[], view?: { seconds: number, done: number } }>,
 *   done(window: number, take: string): Promise<any>,
 *   failed(window: number, take: string): Promise<any>,
 *   lost(window: number): Promise<any>,
 *   close(): Promise<any>,
 * }} SplitTable
 */

/** @returns {SplitTable} */
export function splitTable(retrying, fetchFn = fetch) {
	const ask = async (op, body = {}) => {
		try {
			return await retrying(`split ${op}`, async () => {
				const res = await fetchFn(`http://split.internal/${op}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
				if (res.status === 409) {
					await res.body?.cancel();
					throw Object.assign(new Error('this encode is over'), { fatal: true });
				}
				if (!res.ok) throw new Error(`split ${op} HTTP ${res.status}`);
				return res.json();
			});
		} catch (error) {
			throw Object.assign(new Error(`split: ${errorReason(error)}`), { split: true, over: !!error?.fatal });
		}
	};
	return {
		open: (o) => ask('open', o),
		claim: () => ask('claim'),
		tick: (mine) => ask('tick', { mine }),
		done: (window, take) => ask('done', { window, take }),
		failed: (window, take) => ask('failed', { window, take }),
		lost: (window) => ask('lost', { window }),
		close: () => ask('close'),
	};
}

/** Waits that end early when something happened. */
class Bell {
	#wake = new Set();
	ring() {
		for (const wake of this.#wake) wake();
	}
	wait(ms) {
		return new Promise((resolve) => {
			const done = () => { clearTimeout(timer); this.#wake.delete(done); resolve(); };
			const timer = setTimeout(done, ms);
			this.#wake.add(done);
		});
	}
}

/**
 * Takes windows from the table and encodes them, one at a time, until `next` says to stop; the one before is saved
 * meanwhile. `finished(window, part, saved)` gets each with its files, which it has to delete.
 */
class Encoder {
	/** What this container has taken: told to the table at every tick */
	mine = new Map();
	saving = Promise.resolve();

	constructor(o, finished) {
		this.o = o;
		this.finished = finished;
	}

	ticks() {
		return [...this.mine.values()].map(({ window, take, at }) => ({ window, take, at }));
	}

	/** The table's answer to ticks(): a window that is not ours any more is not encoded further. */
	answered(ticks, ok) {
		ticks.forEach((t, i) => {
			if (ok[i] === false) this.mine.get(t.take)?.lost.abort();
		});
	}

	stop() {
		for (const m of this.mine.values()) m.lost.abort();
	}

	async encode({ window: index, take }) {
		const { input, dir, rungs, info, windows, run, checkInput, log } = this.o;
		const window = windows[index];
		const at = join(dir, `w${index}-${take}`);
		const mine = { window: index, take, at: 0, lost: new globalThis.AbortController() };
		this.mine.set(take, mine);
		try {
			const part = await encodeWindow({ input, at, rungs, info, window, run, checkInput, signal: mine.lost.signal, onSeconds: (s) => { mine.at = Math.max(mine.at, s); } });
			const frames = windowFrames(part.facts.playlists[rungs[0].name], window);
			if (window.frames !== null && frames !== window.frames) throw unjoinable(`${index} has ${frames} of ${window.frames} frames`);
			await this.saving;
			this.saving = this.save(window, take, part);
			// Awaited before the next save; until then a failure of it is not an unhandled one
			this.saving.catch(() => undefined);
		} catch (error) {
			this.mine.delete(take);
			await rm(at, { recursive: true, force: true });
			if (mine.lost.signal.aborted) return log('window given to another container', { window: index });
			throw error;
		}
	}

	async save(window, take, part) {
		const { rungs, work, key, split, log } = this.o;
		const { index } = window;
		let saved = false;
		try {
			const names = windowNames(index, rungs, take);
			await Promise.all(rungs.map((r) => work.save(names[r.name], part.files[r.name])));
			await work.saveJson(`w${index}.json`, { ...part.facts, take, key });
			saved = true;
		} catch (error) {
			log('could not save finished work', { what: `w${index}`, error: errorReason(error) });
		}
		try {
			await this.finished(window, part, saved);
			if (saved) await split.done(index, take);
		} finally {
			this.mine.delete(take);
		}
	}
}

/** Tells the table every TICK_MS what `encoder` is doing. Resolves when `over()`; rejects when the table is lost. */
async function ticking(o, encoder, bell, over, heard) {
	for (let silent = 0; !over();) {
		await bell.wait(o.tickMs ?? TICK_MS);
		if (over()) return;
		const ticks = encoder.ticks();
		try {
			const answer = await o.split.tick(ticks);
			silent = 0;
			encoder.answered(ticks, answer.ok);
			heard(answer);
		} catch (error) {
			if (error.over || ++silent >= TICKS_LOST) throw error;
		}
	}
}

/**
 * The main container's part. Same options as encodeInWindows, and `join(window, part)` for each window in order.
 */
export async function encodeSplit(o) {
	const { dir, rungs, windows, key, work, split, log } = o;
	const bell = new Bell();
	/** Finished here and not joined yet; anything else that is done is fetched */
	const local = new Map();
	let done = new Set();
	let joined = 0;
	let over = false;

	const encoder = new Encoder(o, async (window, part, saved) => {
		const soon = window.index <= joined + 1;
		// Storage that takes nothing would fill the disk with what waits for its turn
		if (!saved && !soon) throw Object.assign(new Error('split: a finished window could not be handed over'), { split: true });
		if (soon) local.set(window.index, part);
		else await rm(part.at, { recursive: true, force: true });
		bell.ring();
	});

	await split.open({ key, seconds: windows.map((w, i) => (i + 1 < windows.length ? windowStart(windows[i + 1]) : o.info.durationSeconds) - windowStart(w)), spec: o.spec });
	log('split', { windows: windows.length });

	const encoding = async () => {
		while (!over) {
			// Between windows, never in one: what is being encoded is finished and saved
			if (o.stopping()) {
				await encoder.saving;
				return o.stopSaved();
			}
			const claim = await split.claim();
			if (claim.wait) {
				// A save that failed is heard here at the latest
				await encoder.saving;
				await bell.wait(o.tickMs ?? TICK_MS);
			} else await encoder.encode(claim);
		}
	};

	const joining = async () => {
		for (const window of windows) {
			const { index } = window;
			let part;
			for (let bad = 0; !part;) {
				if (over) return;
				part = local.get(index);
				if (!part && done.has(index)) {
					part = await savedWindow({ work, key, at: join(dir, `j${index}`), rungs, index });
					if (part && window.frames !== null && windowFrames(part.facts.playlists[rungs[0].name], window) !== window.frames) part = null;
					if (!part) {
						if (++bad > 1) throw unjoinable(`${index} cannot be read back`);
						log('a finished window could not be used: it is encoded again', { window: index });
						await split.lost(index);
						done.delete(index);
						await rm(join(dir, `j${index}`), { recursive: true, force: true });
					}
				}
				if (!part) await bell.wait(o.tickMs ?? TICK_MS);
			}
			await o.join(window, part);
			joined = index + 1;
			local.delete(index);
			await rm(part.at, { recursive: true, force: true });
		}
	};

	let failure = null;
	const parts = [joining(), encoding(), ticking(o, encoder, bell, () => over, (answer) => {
		done = new Set(answer.done);
		o.onProgress(answer.view.seconds, answer.view.done);
		bell.ring();
	})];
	try {
		await Promise.race([parts[0], ...parts.slice(1).map((p) => p.then(() => parts[0]))]);
		await encoder.saving;
		o.onProgress(windowStart(windows.at(-1)), windows.length);
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		over = true;
		encoder.stop();
		bell.ring();
		await Promise.allSettled([...parts, encoder.saving]);
		// After a stop, or a fault the next attempt may not have, helpers go on: it takes what they saved
		if (!failure || (onePassInstead(failure) && !failure.over)) await split.close().catch((error) => log('could not end the split', { error: errorReason(error) }));
	}
}

/**
 * A helper's part: encodes windows until there is none to take. A window it cannot encode goes to the main
 * container, and the helper ends.
 * @param {{ input: string, dir: string, rungs: any[], info: any, windows: any[], key: string, work: any, run: Function, log: Function, checkInput: () => void, stopping: () => boolean, split: SplitTable, tickMs?: number }} o
 */
export async function helpEncode(o) {
	const bell = new Bell();
	let over = false;
	let windows = 0;
	const encoder = new Encoder(o, async (_window, part, saved) => {
		await rm(part.at, { recursive: true, force: true });
		if (!saved) throw new Error('storage did not take a finished window');
		windows++;
	});
	const encoding = async () => {
		while (!o.stopping()) {
			const claim = await o.split.claim();
			if (claim.wait) break;
			try {
				await encoder.encode(claim);
			} catch (error) {
				await o.split.failed(claim.window, claim.take).catch(() => undefined);
				throw error;
			}
		}
		await encoder.saving;
	};
	const working = encoding();
	const ticks = ticking(o, encoder, bell, () => over, () => undefined);
	try {
		await Promise.race([working, ticks.then(() => working)]);
		return windows;
	} finally {
		over = true;
		encoder.stop();
		bell.ring();
		await Promise.allSettled([working, ticks, encoder.saving]);
	}
}
