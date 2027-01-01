/**
 * The fully blurred version of a video (docs/features/blur-women.md §The fully blurred version), made by an object of its
 * own, `veil:<videoId>`. The queue only hands it the job: an upload that waits in the queue never waits for this
 * work, and a transcode of the same video goes on beside it.
 *
 * Every step is one scheduled callback that reads what is stored, so a reset of the object at any point loses nothing. Each try
 * reserves the most it can cost before its container starts, and is stopped at that time (blur-budget.ts). How it
 * ended is stored before it is told, and told until api-videos took it.
 */
import { mediaPrefix, type VeilJobMessage, type VeilReport, type VeilWork } from '@al-ummah/shared-types';
import type { BlurReservation } from './blur-budget';
import { foundNoContainer, isContainerCapacityError } from './container-start';
import { errorText, log } from './env';

export const VEIL_TRIES = 3;
const WATCH_SECONDS = 20;
/** Looks without an answer before the try is given up */
const MAX_SILENT = 6;
/** Starts that found no container, the spending limit unreadable or api-videos away: no try of the work */
const WAIT_SECONDS = 120;
/** About three hours of them; the daily sweep of api-videos begins again after that */
const MAX_WAITS = 90;
const RETRY_SECONDS = [300, 1800];

/** The longest a try may take. Measured: an hour of video takes one to two minutes on a standard-4. */
export const veilMaxSeconds = (durationSeconds: number): number => Math.min(6 * 3600, 300 + Math.ceil(durationSeconds / 10));

interface Order {
	videoId: string;
	jobId: string;
	tries: number;
	waits: number;
	/** Every start reserves under a new name */
	starts: number;
	/** The folder it writes to */
	rev?: string;
	running?: { tryId: string; startedAt: number; until: number; silent: number };
	report?: VeilReport;
}

export type VeilAnswer = { jobId?: string; status: string; error?: string; fatal?: boolean };

/** What VeilRun needs of its object (Transcoder). */
export interface VeilHost {
	storage: Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>;
	now(): number;
	/** Null: not wanted any more */
	work(job: VeilJobMessage): Promise<VeilWork | null>;
	reserve(tryId: string, seconds: number): Promise<BlurReservation>;
	settle(tryId: string, seconds: number): Promise<void>;
	/** Starts the container with what this job may read and write, and gives it the work */
	launch(order: { jobId: string; source: string; prefix: string }): Promise<void>;
	/** Null: no answer */
	ask(): Promise<VeilAnswer | null>;
	running(): boolean;
	stop(): Promise<void>;
	report(report: VeilReport): Promise<void>;
	/** Calls step(jobId) after so many seconds */
	later(seconds: number, jobId: string): Promise<unknown>;
}

export class VeilRun {
	constructor(private readonly host: VeilHost) {}

	private order = () => this.host.storage.get<Order>('veil');
	private save = (order: Order) => this.host.storage.put('veil', order);

	/** From the queue. The same job again only makes sure that it goes on. */
	async take(job: VeilJobMessage): Promise<void> {
		const before = await this.order();
		if (before?.jobId !== job.jobId) {
			if (before?.running) await this.close(before);
			await this.save({ videoId: job.videoId, jobId: job.jobId, tries: 0, waits: 0, starts: 0 });
		}
		await this.host.later(0, job.jobId);
	}

	/** The scheduled callback. Whatever goes wrong here, there is a next one while the job is not over. */
	async step(jobId: string): Promise<void> {
		const order = await this.order();
		if (order?.jobId !== jobId) return;
		try {
			if (order.report) await this.tell(order);
			else if (order.running) await this.watch(order);
			else await this.begin(order);
		} catch (error) {
			log.warn('[Veil] Step failed; again in a while', { videoId: order.videoId, jobId, error: errorText(error) });
			await this.host.later(WAIT_SECONDS, jobId);
		}
	}

	private async begin(order: Order): Promise<void> {
		const { videoId, jobId } = order;
		let work: VeilWork | null;
		try {
			work = await this.host.work({ kind: 'blur_veil', videoId, jobId });
		} catch (error) {
			return this.wait(order, errorText(error));
		}
		if (!work) return void await this.host.storage.delete('veil');
		const seconds = veilMaxSeconds(work.durationSeconds);
		const starts = order.starts + 1;
		const tryId = `veil:${jobId}:${starts}`;
		const asked = await this.host.reserve(tryId, seconds);
		if (!asked.granted) {
			if (asked.reason !== 'limit') return this.wait({ ...order, starts }, `no reservation: ${asked.reason}`);
			return this.over(order, { type: 'failed', error: "the month's spending limit is reached", limit: true });
		}
		const startedAt = this.host.now();
		const next: Order = { ...order, starts, rev: work.rev, running: { tryId, startedAt, until: startedAt + seconds * 1000, silent: 0 } };
		// Kept, and the next look planned, before the start: a container nobody remembers would run without an end
		await this.save(next);
		await this.host.later(WATCH_SECONDS, jobId);
		try {
			await this.host.launch({ jobId, source: mediaPrefix(work.source.access, videoId, work.source.rev), prefix: mediaPrefix('priv', videoId, work.rev) });
		} catch (error) {
			const text = errorText(error);
			await this.close(next);
			if (isContainerCapacityError(error) || foundNoContainer(text)) return this.wait({ ...next, running: undefined }, text);
			return this.failed(next, text, false);
		}
	}

	private async watch(order: Order): Promise<void> {
		const running = order.running!;
		const answer = this.host.running() ? await this.host.ask().catch(() => null) : null;
		const mine = answer?.jobId === order.jobId ? answer : null;
		if (mine?.status === 'ready') {
			await this.close(order);
			return this.over(order, { type: 'ready' });
		}
		const silent = mine ? 0 : running.silent + 1;
		const problem = mine?.status === 'failed' ? mine.error || 'failed'
			: this.host.now() >= running.until ? 'it took too long'
				: !this.host.running() ? 'its container stopped'
					: silent >= MAX_SILENT ? 'no answer from its container' : null;
		if (problem) {
			await this.close(order);
			return this.failed(order, problem, !!mine?.fatal);
		}
		await this.save({ ...order, running: { ...running, silent } });
		await this.host.later(WATCH_SECONDS, order.jobId);
	}

	/** Ends the try's container, and its reservation becomes what it used. Throws when it can't be stopped: it is then still running. */
	private async close({ running, videoId }: Order): Promise<void> {
		await this.host.stop();
		// Not settled: the whole reservation stays counted
		await this.host.settle(running!.tryId, Math.ceil((this.host.now() - running!.startedAt) / 1000)).catch((error: unknown) => log.warn('[Veil] A try was not settled; its whole reservation counts', { videoId, error: errorText(error) }));
	}

	private async wait(order: Order, why: string): Promise<void> {
		const waits = order.waits + 1;
		if (waits > MAX_WAITS) return this.over(order, { type: 'failed', error: why.slice(0, 300) });
		await this.save({ ...order, waits });
		await this.host.later(WAIT_SECONDS, order.jobId);
	}

	private async failed(order: Order, error: string, fatal: boolean): Promise<void> {
		const tries = order.tries + 1;
		log.warn('[Veil] A try failed', { videoId: order.videoId, jobId: order.jobId, tries, error: error.slice(0, 300) });
		if (fatal || tries >= VEIL_TRIES) return this.over(order, { type: 'failed', error: error.slice(0, 300) });
		await this.save({ ...order, tries, running: undefined });
		await this.host.later(RETRY_SECONDS[tries - 1]!, order.jobId);
	}

	private async over(order: Order, how: { type: 'ready' } | { type: 'failed'; error: string; limit?: boolean }): Promise<void> {
		const next: Order = { ...order, running: undefined, report: { videoId: order.videoId, jobId: order.jobId, ...(order.rev ? { rev: order.rev } : {}), ...how } };
		await this.save(next);
		await this.tell(next);
	}

	private async tell(order: Order): Promise<void> {
		await this.host.report(order.report!);
		// Another job may have come while it was told
		if ((await this.order())?.jobId === order.jobId) await this.host.storage.delete('veil');
	}
}
