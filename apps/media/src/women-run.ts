/**
 * The version of a video with only the women blurred (docs/features/blur-women.md §Making the blurred version), made by an object of its
 * own, `women:<videoId>`. The queue only hands it the job: an upload that waits in the queue never waits for this
 * work, and a transcode of the same video goes on beside it.
 *
 * Every step is one scheduled callback that reads what is stored, so a reset of the object at any point loses nothing. There is one
 * chain of them: each plan has a number, and a callback with an older one than the last does nothing. A newer job waits
 * in a place of its own until the next step takes it up, so that no step under way writes over it. Each try reserves the most it can cost before its container starts, and is stopped at that time (blur-budget.ts). How it
 * ended is stored before it is told, and told until api-videos took it.
 */
import { mediaPrefix, WOMEN_MARGIN_SECONDS, WOMEN_STOPPED, WOMEN_TOO_LONG, womenMaxSeconds, type AudioPackageTrack, type WomenJobMessage, type WomenReport, type WomenWork } from '@al-ummah/shared-types';
import type { BlurReservation } from './blur-budget';
import { foundNoContainer, isContainerCapacityError } from './container-start';
import { errorText, log } from './env';

export const WOMEN_TRIES = 2;
const WATCH_SECONDS = 20;
/** So often it says that it still needs its place (slot-state.ts) */
const PLACE_MS = 60_000;
/** And so often it asks whether the version is still wanted, as the word that it is not may be lost */
const WANTED_MS = 10 * 60_000;
/** Looks without an answer before the try is given up */
const MAX_SILENT = 6;
/** The longest a look waits for an answer */
const ASK_SECONDS = 15;
/** And the last look before an upload takes its place, which waits for it */
const LAST_ASK_SECONDS = 3;
/** After each time it had to stop for an upload it waits twice as long, up to about an hour */
const MAX_DOUBLINGS = 5;
/** Days that ended because of uploads, one after the other, before the job is given up */
export const MAX_STOPPED_DAYS = 3;
/** Starts that found no container, the spending limit unreadable or api-videos away: no try of the work */
const WAIT_SECONDS = 120;
/** About three hours of them; the daily sweep of api-videos begins again after that */
const MAX_WAITS = 90;
const RETRY_SECONDS = 300;
/** How often api-videos is told the end before it is left to its sweep: about three hours */
const MAX_TELLS = 90;
/** A chain whose next step is this late is dead: the same job sent again begins a new one */
const DEAD_MS = 10 * 60 * 1000;

interface Order {
	videoId: string;
	jobId: string;
	tries: number;
	waits: number;
	/** Every start reserves under a new name */
	starts: number;
	/** How often it stopped for an upload, and the container seconds of all its tries */
	stops?: number;
	paid?: number;
	/** The number of the last plan, and when its step is due */
	plan: number;
	due: number;
	tells?: number;
	/** The folder it writes to */
	rev?: string;
	running?: { tryId: string; startedAt: number; until: number; silent: number; kept: number; wanted?: number };
	report?: WomenReport;
}

export type WomenAnswer = { jobId?: string; status: string; audio?: boolean; error?: string; fatal?: boolean };

/** What WomenRun needs of its object (Transcoder). */
export interface WomenHost {
	storage: Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>;
	now(): number;
	/** Null: not wanted any more */
	work(job: WomenJobMessage): Promise<WomenWork | null>;
	/** While it is made. Throws where that is not known */
	wanted(job: { videoId: string; jobId: string }): Promise<boolean>;
	reserve(tryId: string, seconds: number, videoId: string): Promise<BlurReservation>;
	settle(tryId: string, seconds: number): Promise<void>;
	/** A container that no upload needs. False: none now */
	place(job: { videoId: string; jobId: string }): Promise<boolean>;
	/** False: an upload needed it */
	keepPlace(jobId: string): Promise<boolean>;
	leavePlace(jobId: string): Promise<void>;
	/** Starts the container with what this job may read and write, and gives it the work */
	launch(order: { jobId: string; source: string; prefix: string; places: string; durationSeconds: number; tracks?: AudioPackageTrack[] }): Promise<void>;
	/** Null: no answer */
	ask(): Promise<WomenAnswer | null>;
	running(): boolean;
	stop(): Promise<void>;
	report(report: WomenReport): Promise<void>;
	/** Calls step(token) after so many seconds */
	later(seconds: number, token: string): Promise<unknown>;
}

/** The step that only takes up a newer job */
const TAKE = 'take';

export class WomenRun {
	constructor(private readonly host: WomenHost) {}

	/** Steps one after the other, also when the object gets two at once */
	private last: Promise<unknown> = Promise.resolve();
	/** Ends the wait for an answer that is under way */
	private hurry: () => void = () => undefined;
	private hurried = false;

	private order = () => this.host.storage.get<Order>('women');
	private save = (order: Order) => this.host.storage.put('women', order);

	/** Plans the one next step, and keeps the order with it. Planned first: a plan nobody kept is still newer than the one that was. */
	private async plan(order: Order, seconds: number): Promise<Order> {
		const next = { ...order, plan: order.plan + 1, due: this.host.now() + seconds * 1000 };
		await this.host.later(seconds, `${next.jobId}:${next.plan}`);
		await this.save(next);
		return next;
	}

	/** From the queue. Never waits for a step. The same job again only makes sure that it goes on. */
	async take(job: WomenJobMessage): Promise<void> {
		const before = await this.order();
		if (before?.jobId === job.jobId && this.host.now() < before.due + DEAD_MS) {
			// Sent again because nobody heard of it for long: api-videos counts no try then
			if (!before.report) await this.host.report({ videoId: job.videoId, jobId: job.jobId, type: 'working' });
			return;
		}
		await this.host.storage.put('women-next', { videoId: job.videoId, jobId: job.jobId });
		await this.host.later(0, TAKE);
	}

	/** Nobody wants this job any more: it is stopped, and pays only what it used. Throws when it can't be stopped: it is then told again. */
	drop(jobId: string): Promise<void> {
		this.hurry();
		const mine = this.last.then(async () => {
			if ((await this.host.storage.get<{ jobId: string }>('women-next'))?.jobId === jobId) await this.host.storage.delete('women-next');
			const order = await this.order();
			if (order?.jobId !== jobId || order.report) return;
			// Told, so that what it wrote goes
			await this.over(order.running ? await this.close(order) : order, { type: 'failed', error: 'not wanted any more', limit: true });
		});
		this.last = mine.catch(() => undefined);
		return mine;
	}

	/** The scheduled callback. Whatever goes wrong here, there is a next one while the job is not over. */
	step(token: string): Promise<void> {
		const mine = this.last.then(() => this.one(token));
		this.last = mine.catch(() => undefined);
		return mine;
	}

	private async one(token: string): Promise<void> {
		const next = await this.host.storage.get<{ videoId: string; jobId: string }>('women-next');
		if (next) {
			try {
				if (await this.takeUp(next)) return;
			} catch (error) {
				log.warn('[BlurWomen] A newer job could not be taken up; again in a while', { ...next, error: errorText(error) });
				await this.host.later(WAIT_SECONDS, TAKE);
			}
		}
		if (token === TAKE) return;
		const order = await this.order();
		const at = token.lastIndexOf(':');
		if (!order || token.slice(0, at) !== order.jobId || Number(token.slice(at + 1)) < order.plan) return;
		try {
			if (order.report) await this.tell(order);
			else if (order.running) await this.watch(order);
			else await this.begin(order);
		} catch (error) {
			log.warn('[BlurWomen] Step failed; again in a while', { videoId: order.videoId, jobId: order.jobId, error: errorText(error) });
			// As it is stored now: the step may have come some way
			const now = await this.order();
			if (now?.jobId === order.jobId) await this.plan(now, WAIT_SECONDS);
		}
	}

	/** The newer job takes the place of the one before, which is stopped, paid and told, so that its files go. False: nobody wants the newer one. */
	private async takeUp(next: { videoId: string; jobId: string }): Promise<boolean> {
		const before = await this.order();
		// Not asked for again: what runs is made as it was asked for
		const again = before?.jobId === next.jobId;
		const wanted = again || !!(await this.host.work({ kind: 'blur_women', ...next }));
		if (wanted) {
			if (before && !again) {
				if (before.running) await this.close(before);
				if (before.report || before.rev) await this.host.report(before.report ?? { videoId: before.videoId, jobId: before.jobId, rev: before.rev, type: 'failed', error: 'a newer job took its place' });
			}
			await this.plan(again ? before : { ...next, tries: 0, waits: 0, starts: 0, plan: 0, due: 0 }, 0);
		}
		// Another may have come while this one was taken up: it has a step of its own
		if ((await this.host.storage.get<{ jobId: string }>('women-next'))?.jobId === next.jobId) await this.host.storage.delete('women-next');
		return wanted;
	}

	private async begin(order: Order): Promise<void> {
		const { videoId, jobId } = order;
		let work: WomenWork | null;
		try {
			work = await this.host.work({ kind: 'blur_women', videoId, jobId });
		} catch (error) {
			return this.wait(order, errorText(error));
		}
		if (!work) {
			// What an earlier try wrote goes when it is told
			if (order.rev) return this.over(order, { type: 'failed', error: 'not wanted any more', limit: true });
			return void await this.host.storage.delete('women');
		}
		// An upload goes first. However long that takes, it is no try
		if (!(await this.host.place({ videoId, jobId }))) return void await this.plan(order, WAIT_SECONDS);
		const seconds = womenMaxSeconds(work.durationSeconds);
		// Stopped for uploads again and again, it could use up the month without an end
		if (order.stops && (order.paid ?? 0) > seconds) {
			await this.host.leavePlace(jobId);
			return this.stoppedToday(order);
		}
		const starts = order.starts + 1;
		const tryId = `women:${jobId}:${starts}`;
		const asked = await this.host.reserve(tryId, seconds + WOMEN_MARGIN_SECONDS, videoId);
		if (!asked.granted) {
			await this.host.leavePlace(jobId);
			if (asked.reason !== 'limit') return this.wait({ ...order, starts }, `no reservation: ${asked.reason}`);
			return this.over(order, { type: 'failed', error: "the month's spending limit is reached", limit: true });
		}
		const startedAt = this.host.now();
		// Kept, and the next look planned, before the start: a container nobody remembers would run without an end
		const next = await this.plan({ ...order, starts, rev: work.rev, running: { tryId, startedAt, until: startedAt + seconds * 1000, silent: 0, kept: startedAt } }, WATCH_SECONDS);
		try {
			await this.host.launch({ jobId, source: mediaPrefix(work.source.access, videoId, work.source.rev), prefix: mediaPrefix('priv', videoId, work.rev), places: work.places, durationSeconds: work.durationSeconds, ...(work.audio ? { tracks: work.audio.tracks } : {}) });
		} catch (error) {
			const text = errorText(error);
			const ended = await this.close(next);
			if (isContainerCapacityError(error) || foundNoContainer(text)) return this.wait(ended, text);
			return this.failed(ended, text, false);
		}
	}

	/** Null: no answer in time, or somebody is in a hurry */
	private async inTime<T>(work: () => Promise<T | null>, seconds: number): Promise<T | null> {
		if (this.hurried) return null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([work(), new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), seconds * 1000); this.hurry = () => { this.hurried = true; resolve(null); }; })]);
		} catch {
			return null;
		} finally {
			clearTimeout(timer);
		}
	}

	private ask(seconds = ASK_SECONDS): Promise<WomenAnswer | null> {
		this.hurried = false;
		return this.inTime(() => this.host.ask(), seconds);
	}

	private async watch(order: Order): Promise<void> {
		const running = order.running!;
		this.hurried = false;
		const answer = this.host.running() ? await this.ask() : null;
		// The look was cut short, which says nothing: giveWay is next, and looks once more before it stops the work
		if (!answer && this.hurried) return void await this.plan(order, WATCH_SECONDS);
		const mine = answer?.jobId === order.jobId ? answer : null;
		if (mine && mine.status !== 'running') return this.ended(order, mine);
		const silent = mine ? 0 : running.silent + 1;
		// Nobody can make it in the time it may take: another try would cost as much and end the same
		const late = this.host.now() >= running.until;
		if (late && mine?.status === 'running') return this.over(await this.close(order), { type: 'failed', error: WOMEN_TOO_LONG, final: true });
		const problem = !this.host.running() ? 'its container stopped'
				: late || silent >= MAX_SILENT ? 'no answer from its container' : null;
		if (problem) return this.failed(await this.close(order), problem, false);
		const now = this.host.now();
		const look = now - (running.wanted ?? running.startedAt) >= WANTED_MS;
		// No answer says nothing
		const wanted = look ? await this.inTime(() => this.host.wanted({ videoId: order.videoId, jobId: order.jobId }), ASK_SECONDS) : null;
		if (look && this.hurried) return void await this.plan(order, WATCH_SECONDS);
		if (wanted === false) return this.over(await this.close(order), { type: 'failed', error: 'not wanted any more', limit: true });
		const keep = now - running.kept >= PLACE_MS;
		if (keep && !(await this.host.keepPlace(order.jobId))) return this.makeRoom(order);
		await this.plan({ ...order, running: { ...running, silent, ...(keep ? { kept: now } : {}), ...(look ? { wanted: now } : {}) } }, WATCH_SECONDS);
	}

	/** Its container says how it ended. */
	private async ended(order: Order, answer: WomenAnswer, tellLater = false): Promise<void> {
		const closed = await this.close(order);
		if (answer.status === 'ready') return this.over(closed, { type: 'ready', ...(answer.audio ? { audio: true as const } : {}) }, tellLater);
		return this.failed(closed, answer.error || 'failed', !!answer.fatal, tellLater);
	}

	/** An upload needs the container: this work stops, and begins again when there is a place. That is no try. The upload waits only until it is stopped. */
	giveWay(): Promise<void> {
		this.hurry();
		const mine = this.last.then(async () => {
			const order = await this.order();
			if (!order?.running) return;
			// It may have ended since the last look
			const answer = this.host.running() ? await this.ask(LAST_ASK_SECONDS) : null;
			if (answer?.jobId === order.jobId && answer.status !== 'running') await this.ended(order, answer, true);
			else await this.makeRoom(order);
		});
		this.last = mine.catch(() => undefined);
		return mine;
	}

	private async makeRoom(order: Order): Promise<void> {
		const closed = await this.close(order);
		const stops = (closed.stops ?? 0) + 1;
		await this.plan({ ...closed, stops }, WAIT_SECONDS * 2 ** Math.min(stops - 1, MAX_DOUBLINGS));
	}

	/** Ends the try's container, and its reservation becomes what it used. Throws when it can't be stopped: it is then still running. */
	private async close({ running, ...before }: Order): Promise<Order> {
		await this.host.stop();
		const seconds = Math.ceil((this.host.now() - running!.startedAt) / 1000);
		const order: Order = { ...before, paid: (before.paid ?? 0) + seconds };
		await this.host.leavePlace(order.jobId);
		// Kept first, so that it is paid once. Not settled: the whole reservation stays counted
		await this.save(order);
		await this.host.settle(running!.tryId, seconds).catch((error: unknown) => log.warn('[BlurWomen] A try was not settled; its whole reservation counts', { videoId: order.videoId, error: errorText(error) }));
		return order;
	}

	/** Left for a day, or given up: each day may cost as much. The count is beside the order, which ends with each day. */
	private async stoppedToday(order: Order): Promise<void> {
		const before = await this.host.storage.get<{ jobId: string; days: number }>('women-stopped');
		const days = (before?.jobId === order.jobId ? before.days : 0) + 1;
		if (days >= MAX_STOPPED_DAYS) return this.over(order, { type: 'failed', error: WOMEN_STOPPED, final: true });
		await this.over(order, { type: 'failed', error: 'uploads needed its place again and again', limit: true });
		await this.host.storage.put('women-stopped', { jobId: order.jobId, days });
	}

	private async wait(order: Order, why: string): Promise<void> {
		const waits = order.waits + 1;
		if (waits > MAX_WAITS) return this.over(order, { type: 'failed', error: why.slice(0, 300) });
		await this.plan({ ...order, waits }, WAIT_SECONDS);
	}

	private async failed(order: Order, error: string, fatal: boolean, tellLater = false): Promise<void> {
		const tries = order.tries + 1;
		log.warn('[BlurWomen] A try failed', { videoId: order.videoId, jobId: order.jobId, tries, error: error.slice(0, 300) });
		if (fatal || tries >= WOMEN_TRIES) return this.over(order, { type: 'failed', error: error.slice(0, 300), ...(fatal ? { final: true as const } : {}) }, tellLater);
		await this.plan({ ...order, tries }, RETRY_SECONDS);
	}

	private async over(order: Order, how: { type: 'ready'; audio?: true } | { type: 'failed'; error: string; limit?: boolean; final?: true }, tellLater = false): Promise<void> {
		if (!('limit' in how)) await this.host.storage.delete('women-stopped');
		const next: Order = { ...order, report: { videoId: order.videoId, jobId: order.jobId, ...(order.rev ? { rev: order.rev } : {}), ...how } };
		if (tellLater) return void await this.plan(next, 0);
		await this.save(next);
		await this.tell(next);
	}

	private async tell(order: Order): Promise<void> {
		try {
			await this.host.report(order.report!);
		} catch (error) {
			const tells = (order.tells ?? 0) + 1;
			log.warn('[BlurWomen] How it ended was not taken', { videoId: order.videoId, jobId: order.jobId, tells, error: errorText(error) });
			// The sweep of api-videos asks for it anew
			if (tells >= MAX_TELLS) return void await this.host.storage.delete('women');
			return void await this.plan({ ...order, tells }, WAIT_SECONDS);
		}
		await this.host.storage.delete('women');
	}
}
