/** The TranscodeSlots Durable Object (rules and state in slot-state.ts). */
import { DurableObject } from 'cloudflare:workers';
import { acquireHelpers, acquireSlot, acquireSpare, emptySlots, pruneSlots, releaseHelper, releaseSlot, renewHelper, renewSlot, type SlotAnswer, type SlotLine, type SlotState, waitingExports } from './slot-state';
import type { ExportWait, TranscodeRange } from '@al-ummah/shared-types';
import { blurLimit, currentBudget, emptyBudget, holdBlur, reserveBlur, settleBlur, viewBudget, type BlurBudget, type BlurBudgetView, type BlurJobKind, type BlurReservation } from './blur-budget';
import { objectRunsForTenant, tenantObjectEnv } from '@al-ummah/tenancy/worker';
import { errorText, log, type Env } from './env';

/** A job does not wait longer than this for a helper to give its container back. */
const EVICT_WAIT_MS = 10_000;

export class TranscodeSlots extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, tenantObjectEnv(ctx, env));
	}

	private async load(): Promise<SlotState> {
		return (await this.ctx.storage.get<SlotState>('slots')) ?? emptySlots();
	}

	async acquire(videoId: string, jobId: string, range: TranscodeRange, line?: SlotLine): Promise<SlotAnswer> {
		const { state, answer, evicted } = acquireSlot(await this.load(), videoId, jobId, range, Date.now(), line);
		await this.ctx.storage.put('slots', state);
		await this.stopThose(evicted);
		return answer;
	}

	private async stopThose(evicted: string[]): Promise<void> {
		if (!evicted.length) return;
		const stopped = Promise.all(evicted.map((id) => this.env.TRANSCODER.get(this.env.TRANSCODER.idFromString(id)).stopHelping('a job needs its place')
			.catch((error: unknown) => log.warn('[MediaSlots] Could not stop a helper', { helper: id, error: errorText(error) }))));
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([stopped, new Promise((resolve) => { timer = setTimeout(resolve, EVICT_WAIT_MS); })]);
		clearTimeout(timer);
	}

	async acquireHelpers(videoId: string, jobId: string, ids: string[], range: TranscodeRange): Promise<string[]> {
		const { state, granted, evicted } = acquireHelpers(await this.load(), videoId, jobId, ids, range, Date.now());
		await this.ctx.storage.put('slots', state);
		await this.stopThose(evicted);
		return granted;
	}

	async acquireSpare(id: string, videoId: string, jobId: string, range: TranscodeRange): Promise<boolean> {
		const { state, granted } = acquireSpare(await this.load(), id, videoId, jobId, range, Date.now());
		await this.ctx.storage.put('slots', state);
		return granted;
	}

	async renewHelper(id: string, jobId: string): Promise<boolean> {
		const { state, kept } = renewHelper(await this.load(), id, jobId, Date.now());
		await this.ctx.storage.put('slots', state);
		return kept;
	}

	async releaseHelper(id: string, jobId: string): Promise<void> {
		await this.ctx.storage.put('slots', releaseHelper(await this.load(), id, jobId, Date.now()));
	}

	async renew(videoId: string, jobId: string, until: number): Promise<void> {
		await this.ctx.storage.put('slots', renewSlot(await this.load(), videoId, jobId, until, Date.now()));
	}

	async release(videoId: string, jobId: string): Promise<void> {
		await this.ctx.storage.put('slots', releaseSlot(await this.load(), videoId, jobId, Date.now()));
	}

	/** The Studio exports that wait, and why (the admin's troubleshooting page). */
	async waitingExports(): Promise<ExportWait[]> {
		return waitingExports(await this.load(), Date.now());
	}

	/** Slots in use and jobs waiting (diagnostics). */
	async snapshot(): Promise<{ inUse: number; waiting: number; allowed: number }> {
		const state = pruneSlots(await this.load(), Date.now());
		return { inUse: Object.keys(state.leases).length, waiting: Object.keys(state.waiters).length, allowed: state.allowed };
	}

	// The spending limit of blurring women (blur-budget.ts), in the object named 'blur-budget'

	private async budget(): Promise<BlurBudget> {
		return (await this.ctx.storage.get<BlurBudget>('blur-budget')) ?? emptyBudget(Date.now());
	}

	async reserveBlur(tryId: string, kind: BlurJobKind, seconds: number, held?: string): Promise<BlurReservation> {
		const { state, answer } = reserveBlur(await this.budget(), blurLimit(this.env.BLUR_BUDGET_CENTS), tryId, kind, seconds, Date.now(), held);
		await this.ctx.storage.put('blur-budget', state);
		return answer;
	}

	async holdBlur(id: string, seconds: number): Promise<void> {
		await this.ctx.storage.put('blur-budget', holdBlur(await this.budget(), id, seconds, Date.now()));
	}

	/** What was kept is not needed: nothing ran. */
	async dropBlurHold(id: string): Promise<void> {
		const state = currentBudget(await this.budget(), Date.now());
		delete state.open[id];
		await this.ctx.storage.put('blur-budget', state);
	}

	async settleBlur(tryId: string, seconds: number): Promise<void> {
		await this.ctx.storage.put('blur-budget', settleBlur(await this.budget(), tryId, seconds, Date.now()));
	}

	async blurBudget(): Promise<BlurBudgetView> {
		return viewBudget(await this.budget(), blurLimit(this.env.BLUR_BUDGET_CENTS), Date.now());
	}
}

objectRunsForTenant(TranscodeSlots);
