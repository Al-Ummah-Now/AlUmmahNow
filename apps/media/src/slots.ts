/** The TranscodeSlots Durable Object (rules and state in slot-state.ts). */
import { DurableObject } from 'cloudflare:workers';
import { acquireHelpers, acquireSlot, emptySlots, pruneSlots, releaseHelper, releaseSlot, renewHelper, renewSlot, type SlotAnswer, type SlotState } from './slot-state';
import type { TranscodeRange } from '@al-ummah/shared-types';
import { errorText, log, type Env } from './env';

/** A job does not wait longer than this for a helper to give its container back. */
const EVICT_WAIT_MS = 10_000;

export class TranscodeSlots extends DurableObject<Env> {
	private async load(): Promise<SlotState> {
		return (await this.ctx.storage.get<SlotState>('slots')) ?? emptySlots();
	}

	async acquire(videoId: string, jobId: string, range: TranscodeRange): Promise<SlotAnswer> {
		const { state, answer, evicted } = acquireSlot(await this.load(), videoId, jobId, range, Date.now());
		await this.ctx.storage.put('slots', state);
		if (evicted.length) {
			const stopped = Promise.all(evicted.map((name) => this.env.TRANSCODER.get(this.env.TRANSCODER.idFromName(name)).stopHelping('a job needs its place')
				.catch((error: unknown) => log.warn('[MediaSlots] Could not stop a helper', { helper: name, error: errorText(error) }))));
			await Promise.race([stopped, new Promise((resolve) => setTimeout(resolve, EVICT_WAIT_MS))]);
		}
		return answer;
	}

	async acquireHelpers(videoId: string, jobId: string, names: string[], range: TranscodeRange): Promise<string[]> {
		const { state, granted } = acquireHelpers(await this.load(), videoId, jobId, names, range, Date.now());
		await this.ctx.storage.put('slots', state);
		return granted;
	}

	async renewHelper(name: string, jobId: string): Promise<boolean> {
		const { state, kept } = renewHelper(await this.load(), name, jobId, Date.now());
		await this.ctx.storage.put('slots', state);
		return kept;
	}

	async releaseHelper(name: string, jobId: string): Promise<void> {
		await this.ctx.storage.put('slots', releaseHelper(await this.load(), name, jobId, Date.now()));
	}

	async renew(videoId: string, jobId: string, until: number): Promise<void> {
		await this.ctx.storage.put('slots', renewSlot(await this.load(), videoId, jobId, until, Date.now()));
	}

	async release(videoId: string, jobId: string): Promise<void> {
		await this.ctx.storage.put('slots', releaseSlot(await this.load(), videoId, jobId, Date.now()));
	}

	/** Slots in use and jobs waiting (diagnostics). */
	async snapshot(): Promise<{ inUse: number; waiting: number; allowed: number }> {
		const state = pruneSlots(await this.load(), Date.now());
		return { inUse: Object.keys(state.leases).length, waiting: Object.keys(state.waiters).length, allowed: state.allowed };
	}
}

