/**
 * The two sides of a split encode (split.ts has its rules) as Durable Objects run them.
 *
 * SplitRun is the job's object: it keeps the table of windows, answers the containers (split.internal), and
 * starts and stops helpers. SplitHelper is a helper: an object of its own, named `split:<video>:h<n>`, with
 * one container that encodes windows. Both keep everything in storage, so a reset (every deploy) changes
 * nothing: the containers go on, and the next call finds the table where it was.
 */
import { errorText, log, type Env } from './env';
import { claimWindow, helperGone, helperSeen, helpersSilent, helpersWanted, MAIN, openSplit, renewWindow, splitView, windowDone, windowFailed, windowLost, type SplitState, type SplitView } from './split';
import { readTranscodeLimit, slotsOf } from './slot-state';
import { readLongVideos } from './long-videos';
import { workPrefix, type JobState } from './jobs';

/** What a helper is asked to do. */
export interface HelperOrder {
	videoId: string;
	jobId: string;
	/** Its name in the table: h1, h2, … */
	by: string;
	token: string;
	key: string;
	/** JSON, from the main container to the helper's (server.mjs runHelp) */
	spec: string;
	workPrefix: string;
	source: { videoId: string; edit?: JobState['studioSource'] };
	/** Its container has taken the work */
	launched?: true;
}

/** Which container asks: bound to its split.internal when it starts. */
export interface SplitCaller {
	videoId: string;
	jobId: string;
	by: string;
	/** A helper's start (HelperOrder.token), or the main container's attempt (JobState.attemptStartedAt) */
	token: string;
}

export interface SplitAnswer {
	status: number;
	/** JSON */
	body: string;
}

const over: SplitAnswer = { status: 409, body: '{"error":"over"}' };
const bad: SplitAnswer = { status: 400, body: '{"error":"bad request"}' };
const ok = (body: unknown = {}): SplitAnswer => ({ status: 200, body: JSON.stringify(body) });

/** The most windows one encode has: a day of video in windows of a minute and a half */
const WINDOWS_MAX = 1000;
const TAKE = /^[a-z0-9]{6,16}$/;
const newToken = () => crypto.randomUUID().replaceAll('-', '').slice(0, 12);

export const helperObject = (env: Pick<Env, 'TRANSCODER'>, videoId: string, by: string) => env.TRANSCODER.idFromName(`split:${videoId}:${by}`);

/** Helpers' container time of a job, beside its own (JobState.priorSeconds) */
interface Spent {
	jobId: string;
	seconds: number;
}

type Storage = Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>;

export class SplitRun {
	constructor(
		private readonly storage: Storage,
		private readonly env: Env,
		private readonly job: () => Promise<JobState | undefined>,
	) {}

	/** One change of the table at a time. */
	private last: Promise<unknown> = Promise.resolve();
	private alone<T>(change: () => Promise<T>): Promise<T> {
		const mine = this.last.then(change);
		this.last = mine.catch(() => undefined);
		return mine;
	}

	private load = () => this.storage.get<SplitState>('split');
	private async change(next: (state: SplitState) => SplitState): Promise<void> {
		const state = await this.load();
		if (state) await this.storage.put('split', next(state));
	}

	/** Whether this attempt may be split: the setting is on, and there is a machine to be had beside its own. */
	async wanted(job: JobState, lastAttempt: boolean): Promise<boolean> {
		if (lastAttempt || job.prebuilt) return false;
		const [{ enabled, maxMachines }, range] = await Promise.all([readLongVideos(this.env), readTranscodeLimit(this.env)]);
		return enabled && Math.min(maxMachines, range.max) > 1;
	}

	/** split.internal, from the job's own container or a helper's. 409: what it works on is over, and it stops. */
	ask(who: SplitCaller, op: string, body: Record<string, unknown>): Promise<SplitAnswer> {
		return this.alone(async () => {
			const now = Date.now();
			const job = await this.job();
			if (!job || job.jobId !== who.jobId) return over;
			const main = who.by === MAIN;
			if (main && (job.status !== 'running' || String(job.attemptStartedAt) !== who.token)) return over;
			let state = await this.load();
			if (main && op === 'open') return this.open(job, state, body, now);
			if (!state || state.jobId !== job.jobId) return over;
			// Helpers go on while the main container is being replaced
			if (!main) {
				if (state.helpers[who.by]?.token !== who.token || !['running', 'stopping', 'waiting_retry'].includes(job.status)) return over;
				state = helperSeen(state, who.by, now);
			}
			const { window, take } = body as { window: number; take: string };
			const save = async (next: SplitState, answer: unknown = {}) => {
				await this.storage.put('split', next);
				return ok(answer);
			};
			if (op === 'claim') {
				const { state: next, claim } = claimWindow(state, who.by, newToken(), now);
				return save(next, claim);
			}
			if (op === 'tick') {
				const mine = Array.isArray(body.mine) ? (body.mine as { window: number; take: string; at: number }[]).slice(0, 8) : [];
				const kept: boolean[] = [];
				for (const m of mine) {
					const renewed = renewWindow(state, m.window, m.take, m.at, now);
					state = renewed.state;
					kept.push(renewed.ok);
				}
				return save(state, main ? { ok: kept, done: state.windows.flatMap((w, i) => (w.state === 'done' ? [i] : [])), view: splitView(state, now) } : { ok: kept });
			}
			if (op === 'lost' && main) return save(windowLost(state, window));
			if (typeof take !== 'string' || !TAKE.test(take)) return bad;
			if (op === 'done') {
				const next = windowDone(state, window, take);
				return save(next.state, { ok: next.ok });
			}
			if (op === 'failed') return save(windowFailed(state, window, take));
			return bad;
		});
	}

	private async open(job: JobState, prev: SplitState | undefined, body: Record<string, unknown>, now: number): Promise<SplitAnswer> {
		const seconds = body.seconds as number[];
		if (typeof body.key !== 'string' || !Array.isArray(seconds) || !seconds.length || seconds.length > WINDOWS_MAX || !seconds.every((s) => s > 0) || !body.spec) return bad;
		const state = openSplit(prev, { jobId: job.jobId, key: body.key, seconds }, now);
		await this.storage.put('split', state);
		await this.storage.put('splitSpec', JSON.stringify(body.spec));
		// Helpers of another encode (a new FFmpeg, say) have nothing to do here
		const gone = Object.entries(prev?.helpers ?? {}).filter(([by, h]) => state.helpers[by]?.token !== h.token);
		if (prev && gone.length) {
			await this.spend(prev.jobId, gone.map(([, h]) => h.since), now);
			void this.stopAll(job.videoId, gone.map(([by, h]) => [by, h.token]), 'another encode began');
		}
		return ok();
	}

	/** The encode is over, or goes on without helpers: they stop, and their files count for nothing more. */
	async end(videoId: string, reason: string): Promise<void> {
		const state = await this.alone(async () => {
			const was = await this.load();
			if (!was) return undefined;
			await this.storage.delete('split');
			await this.storage.delete('splitSpec');
			await this.spend(was.jobId, Object.values(was.helpers).map((h) => h.since), Date.now());
			return was;
		});
		if (state) await this.stopAll(videoId, Object.entries(state.helpers).map(([by, h]) => [by, h.token]), reason);
	}

	private async stopAll(videoId: string, helpers: [string, string][], reason: string): Promise<void> {
		await Promise.all(helpers.map(([by, token]) => this.env.TRANSCODER.get(helperObject(this.env, videoId, by)).stopHelping(reason, token)
			.catch((error: unknown) => log.warn('[Split] Could not stop a helper; it stops at its next word with the job', { videoId, helper: by, error: errorText(error) }))));
	}

	/** A helper ended (SplitHelper.end). Its window is free for another. */
	async left(by: string, token: string, failed: boolean): Promise<void> {
		await this.alone(async () => {
			const state = await this.load();
			const helper = state?.helpers[by];
			if (!state || helper?.token !== token) return;
			await this.storage.put('split', helperGone(state, by, failed));
			await this.spend(state.jobId, [helper.since], Date.now());
		});
	}

	/** Every minute while the job runs, and when its windows are known: helpers as many as are of use and free. */
	async tend(job: JobState): Promise<void> {
		try {
			const state = await this.load();
			if (!state || state.jobId !== job.jobId) return;
			const { enabled, maxMachines } = await readLongVideos(this.env);
			const now = Date.now();
			const leave = enabled ? helpersSilent(state, now) : Object.keys(state.helpers);
			for (const by of leave) {
				const { token } = state.helpers[by]!;
				await this.left(by, token, enabled);
				await this.stopAll(job.videoId, [[by, token]], enabled ? 'not heard from' : 'switched off');
			}
			if (enabled) await this.start(job, maxMachines);
		} catch (error) {
			log.warn('[Split] Could not look after the helpers; the job goes on', { videoId: job.videoId, jobId: job.jobId, error: errorText(error) });
		}
	}

	private async start(job: JobState, maxMachines: number): Promise<void> {
		const state = await this.load();
		const spec = await this.storage.get<string>('splitSpec');
		if (!state || !spec) return;
		const wanted = helpersWanted(state, maxMachines);
		if (!wanted) return;
		const names = Array.from({ length: maxMachines - 1 }, (_, i) => `h${i + 1}`).filter((by) => !state.helpers[by]).slice(0, wanted);
		const slots = slotsOf(this.env);
		const ids = new Map(names.map((by) => [helperObject(this.env, job.videoId, by).toString(), by]));
		const granted = await slots.acquireHelpers(job.videoId, job.jobId, [...ids.keys()], await readTranscodeLimit(this.env));
		await Promise.all(granted.map(async (id) => {
			const by = ids.get(id)!;
			const token = newToken();
			// In the table before it starts: what it asks is answered, and it is stopped with the others
			const listed = await this.alone(async () => {
				const [current, latest] = [await this.job(), await this.load()];
				if (current?.jobId !== job.jobId || current.status !== 'running' || latest?.jobId !== job.jobId || latest.key !== state.key || latest.helpers[by]) return false;
				const now = Date.now();
				await this.change((s) => ({ ...s, helpers: { ...s.helpers, [by]: { since: now, seen: now, token } } }));
				return true;
			});
			if (!listed) return void await slots.releaseHelper(id, job.jobId).catch(() => undefined);
			try {
				await this.env.TRANSCODER.get(this.env.TRANSCODER.idFromString(id)).help({
					videoId: job.videoId, jobId: job.jobId, by, token, key: state.key, spec, workPrefix: workPrefix(job),
					source: { videoId: job.videoId, ...(job.studioSource ? { edit: job.studioSource } : {}) },
				});
			} catch (error) {
				log.warn('[Split] Could not start a helper', { videoId: job.videoId, helper: by, error: errorText(error) });
				await this.left(by, token, true);
				await slots.releaseHelper(id, job.jobId).catch(() => undefined);
			}
		}));
	}

	private async spend(jobId: string, since: number[], now: number): Promise<void> {
		if (!since.length) return;
		const spent = await this.storage.get<Spent>('splitSpent');
		await this.storage.put('splitSpent', { jobId, seconds: (spent?.jobId === jobId ? spent.seconds : 0) + since.reduce((n, at) => n + Math.max(0, now - at) / 1000, 0) });
	}

	/** Container seconds of a job's helpers, those still at work included. */
	async seconds(jobId: string, now = Date.now()): Promise<number> {
		const [spent, state] = [await this.storage.get<Spent>('splitSpent'), await this.load()];
		const working = state?.jobId === jobId ? Object.values(state.helpers).reduce((n, h) => n + Math.max(0, now - h.since) / 1000, 0) : 0;
		return Math.round((spent?.jobId === jobId ? spent.seconds : 0) + working);
	}

	async view(jobId: string): Promise<SplitView | null> {
		const state = await this.load();
		return state?.jobId === jobId ? splitView(state, Date.now()) : null;
	}
}

/** What SplitHelper needs of its object (Transcoder). */
export interface HelperHost {
	/** This object's id, as TranscodeSlots knows it */
	id: string;
	storage: Storage;
	env: Env;
	running(): boolean;
	/** Starts the container with what this helper may reach, and gives it the work */
	launch(order: HelperOrder): Promise<void>;
	status(): Promise<{ status?: string; jobId?: string } | null>;
	destroy(): Promise<void>;
	later(seconds: number, callback: 'helpStart' | 'helpWatch', token: string): Promise<unknown>;
}

const WATCH_SECONDS = 60;

export class SplitHelper {
	constructor(private readonly host: HelperHost) {}

	private order = () => this.host.storage.get<HelperOrder>('help');

	/** Asked by the job's object. The container starts from this object's own alarm, so a reset does not lose it. */
	async help(order: HelperOrder): Promise<void> {
		if (await this.order()) await this.end('asked again', false);
		await this.host.storage.put('help', order);
		await this.host.later(0, 'helpStart', order.token);
	}

	async begin(token: string): Promise<void> {
		const order = await this.order();
		if (order?.token !== token) return;
		await this.host.later(WATCH_SECONDS, 'helpWatch', token);
		try {
			await this.host.launch(order);
			if ((await this.order())?.token === token) await this.host.storage.put('help', { ...order, launched: true });
		} catch (error) {
			await this.end(`start: ${errorText(error).slice(0, 200)}`, true, token);
		}
	}

	/** Every minute: keeps the container awake and its place taken, and ends when either is gone. */
	async watch(token: string): Promise<void> {
		const order = await this.order();
		if (order?.token !== token) return;
		if (!this.host.running()) return void await this.end('its container is gone', false, token);
		const status = await this.host.status().catch(() => null);
		if (status?.status === 'ready' || status?.status === 'failed') return void await this.end(`it ${status.status === 'ready' ? 'is done' : 'failed'}`, status.status === 'failed', token);
		// Null: not reached now. The job's object gives up on it after HELPER_SILENT_MS
		const kept = await slotsOf(this.host.env).renewHelper(this.host.id, order.jobId).catch(() => true);
		if (!kept) return void await this.end('a job needs its place', false, token);
		await this.host.later(WATCH_SECONDS, 'helpWatch', token);
	}

	/**
	 * This object's container stopped. True: that was a helper's. The platform may say so late, when the next
	 * order is here already: only a container that took the work can lose it.
	 */
	async stopped(reason: string, failed: boolean): Promise<boolean> {
		const order = await this.order();
		if (order?.launched && !this.host.running()) await this.end(reason, failed, order.token);
		return !!order;
	}

	/** True: this object was a helper, and is not any more. */
	async end(reason: string, failed: boolean, token?: string): Promise<boolean> {
		const order = await this.order();
		if (!order || (token && order.token !== token)) return false;
		// First: its container's stop is ours from here on
		await this.host.storage.delete('help');
		log.warn('[Split] A helper stopped', { videoId: order.videoId, jobId: order.jobId, helper: order.by, reason });
		await this.host.destroy().catch(() => undefined);
		const { env } = this.host;
		await slotsOf(env).releaseHelper(this.host.id, order.jobId).catch((error: unknown) => log.warn('[Split] Could not give a place back; it lapses', { error: errorText(error) }));
		await env.TRANSCODER.get(env.TRANSCODER.idFromName(order.videoId)).helperLeft(order.by, order.token, failed)
			.catch((error: unknown) => log.warn('[Split] Could not say that a helper left; the job finds out', { videoId: order.videoId, error: errorText(error) }));
		return true;
	}
}
