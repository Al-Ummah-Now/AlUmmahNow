/**
 * Test helpers: in-memory R2 bucket and a Hono/chanfana app factory that
 * mirrors the production auth context wiring.
 */
import './text-modules';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { errorHandler } from '../src/middleware/error-handler';
import { fromHono } from 'chanfana';

const bytesOf = (value: unknown) => (value instanceof ArrayBuffer ? value.byteLength : new TextEncoder().encode(String(value)).byteLength);

export class MemoryBucket {
	store = new Map<string, string>();
	/** Last-write time per key, reported as R2Object.uploaded by list(). */
	uploaded = new Map<string, Date>();
	/** Number of get/put/delete/list calls (to check operation budgets). */
	calls = 0;

	constructor(initial: Record<string, unknown> = {}) {
		for (const [k, v] of Object.entries(initial)) {
			this.store.set(k, JSON.stringify(v));
			this.uploaded.set(k, this.tick());
		}
	}

	/** Write time of the next write: like R2's `uploaded`, later writes get later times. */
	private lastWrite = 0;
	private tick(): Date {
		this.lastWrite = Math.max(Date.now(), this.lastWrite + 1);
		return new Date(this.lastWrite);
	}

	/** Version per key, exposed as the R2 etag (for conditional puts). */
	versions = new Map<string, number>();
	private customMetadata = new Map<string, Record<string, string>>();

	etag(key: string): string {
		return `v${this.versions.get(key) ?? 0}`;
	}

	async get(key: string) {
		this.calls++;
		const raw = this.store.get(key);
		if (raw === undefined) return null;
		const customMetadata = this.customMetadata.get(key);
		return { key, etag: this.etag(key), uploaded: this.uploaded.get(key), json: async () => JSON.parse(raw), text: async () => raw, arrayBuffer: async () => new Response(raw).arrayBuffer(), ...(customMetadata ? { customMetadata } : {}) };
	}

	/** Like R2 head(): metadata without the body, null when missing. */
	async head(key: string) {
		this.calls++;
		return this.store.has(key) ? { key, size: bytesOf(this.store.get(key)), etag: this.etag(key), uploaded: this.uploaded.get(key), customMetadata: this.customMetadata.get(key) } : null;
	}

	/**
	 * Like R2: resolves to null when an `onlyIf` precondition fails
	 * (`etagMatches`, or `etagDoesNotMatch: '*'` = create only).
	 */
	async put(key: string, value: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string }; customMetadata?: Record<string, string> }) {
		this.calls++;
		const expected = options?.onlyIf?.etagMatches;
		if (expected !== undefined && (!this.store.has(key) || expected !== this.etag(key))) return null;
		const notExpected = options?.onlyIf?.etagDoesNotMatch;
		if (notExpected === '*' && this.store.has(key)) return null;
		if (notExpected !== undefined && notExpected !== '*' && this.store.has(key) && notExpected === this.etag(key)) return null;
		this.store.set(key, value);
		if (options?.customMetadata) this.customMetadata.set(key, options.customMetadata);
		else this.customMetadata.delete(key);
		const uploaded = this.tick();
		this.uploaded.set(key, uploaded);
		this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
		return { key, etag: this.etag(key), uploaded };
	}

	async delete(keys: string | string[]) {
		this.calls++;
		for (const key of Array.isArray(keys) ? keys : [keys]) {
			this.store.delete(key);
			this.customMetadata.delete(key);
			this.uploaded.delete(key);
			// Keep the version counter so a re-created key gets a new etag (as R2 does)
		}
	}

	async list(opts: { limit?: number; cursor?: string; prefix?: string; startAfter?: string; include?: string[]; delimiter?: string } = {}) {
		this.calls++;
		// Key-based cursor like R2: resumes after the last returned key, so
		// deleting objects between pages does not skip any.
		const from = opts.prefix?.length ?? 0;
		const under = [...this.store.keys()].filter((k) => !opts.prefix || k.startsWith(opts.prefix));
		// With a delimiter, what is in a folder below comes as the folder
		const inFolder = (k: string) => !!opts.delimiter && k.includes(opts.delimiter, from);
		const folders = [...new Set(under.filter(inFolder).map((k) => k.slice(0, k.indexOf(opts.delimiter!, from) + 1)))].sort();
		const keys = under
			.filter((k) => !inFolder(k))
			.sort()
			.filter((k) => !opts.cursor || k > opts.cursor)
			.filter((k) => !opts.startAfter || k > opts.startAfter);
		const limit = opts.limit ?? 1000;
		const page = keys.slice(0, limit);
		const truncated = limit < keys.length;
		return {
			objects: page.map((key) => ({ key, etag: this.etag(key), uploaded: this.uploaded.get(key), ...(opts.include?.includes('customMetadata') ? { customMetadata: this.customMetadata.get(key) } : {}) })),
			truncated,
			cursor: truncated ? page[page.length - 1] : undefined,
			delimitedPrefixes: folders,
		};
	}

	read<T = any>(key: string): T | null {
		const raw = this.store.get(key);
		return raw === undefined ? null : JSON.parse(raw);
	}
}

export class MemoryQueue {
	messages: any[] = [];
	async send(msg: unknown) {
		this.messages.push(msg);
	}
}

/**
 * Build an app with the given routes. `userId` simulates authMiddleware /
 * optionalAuthMiddleware having validated a token.
 */
export function buildApp(
	register: (router: any) => void,
	auth?: { userId: string; email?: string; roles?: string[]; channelOwnerId?: string; agent?: Record<string, unknown> } | null,
) {
	const app = new Hono();
	// The production error handler (index.ts): status mapping, Retry-After on a lost write race
	app.onError(errorHandler);
	app.use('*', async (c, next) => {
		if (auth) {
			c.set('auth' as never, { userId: auth.userId, email: auth.email ?? `${auth.userId}@test.local`, payload: auth.roles ? { roles: auth.roles } : {} } as never);
			c.set('userId' as never, auth.userId as never);
			// A channel member acting as the channel (lib/channelAccess.ts)
			if (auth.channelOwnerId) c.set('channelOwnerId' as never, auth.channelOwnerId as never);
			// An agent token that passed the gate (lib/agents/gate.ts)
			if (auth.agent) c.set('agent' as never, auth.agent as never);
		}
		await next();
	});
	const router = fromHono(app);
	register(router);
	return app;
}

export function videoFixture(overrides: Record<string, unknown> = {}) {
	return {
		id: 'v1',
		title: 'Video',
		userId: 'owner',
		channelId: 'owner-ch',
		dateCreated: '2026-01-01T00:00:00.000Z',
		dateModified: '2026-01-01T00:00:00.000Z',
		views: 0,
		tags: [],
		availableResolutions: [],
		comments: [],
		likes: [],
		dislikes: [],
		isPublic: true,
		isLive: false,
		...overrides,
	};
}

export function commentFixture(id: string, overrides: Record<string, unknown> = {}) {
	return {
		id,
		videoId: 'v1',
		userId: 'u1',
		channelId: 'ch1',
		text: `comment ${id}`,
		dateCreated: '2026-01-01T00:00:00.000Z',
		dateModified: '2026-01-01T00:00:00.000Z',
		likes: [],
		dislikes: [],
		replies: [],
		isEdited: false,
		isDeleted: false,
		isPinned: false,
		...overrides,
	};
}

/** A MemoryBucket whose calls take a random few ms, so parallel requests interleave like isolates. */
export class SlowBucket extends MemoryBucket {
	private pause() {
		return new Promise<void>((r) => setTimeout(r, Math.floor(Math.random() * 4)));
	}
	async get(key: string) {
		await this.pause();
		return super.get(key);
	}
	async put(key: string, value: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
		await this.pause();
		return super.put(key, value, options);
	}
}

/** A SlowBucket with R2's limit: for `windowMs` after a stored write, every other write of that key is refused (10058). */
export class KeyRateBucket extends SlowBucket {
	refused = 0;
	private busy = new Set<string>();
	constructor(initial: Record<string, unknown> = {}, private readonly windowMs = 1000) {
		super(initial);
	}
	async put(key: string, value: string, options?: Parameters<SlowBucket['put']>[2]) {
		if (this.busy.has(key)) {
			this.refused++;
			throw new Error('put: Reduce your concurrent request rate for the same object. (10058)');
		}
		const written = await super.put(key, value, options);
		if (written) {
			this.busy.add(key);
			setTimeout(() => this.busy.delete(key), this.windowMs);
		}
		return written;
	}
}

/**
 * Runs `work` on a clock of the test's own (a tick per turn of the event loop) with Math.random a seeded sequence. Parallel
 * writers interleave by the bucket's pauses and the backoff between attempts, both random milliseconds: on the real
 * clock a busy machine fires the timers in bunches, more writers collide, and a writer now and then loses every attempt
 * (#1993). Here a seed always gives the same interleaving, whatever the machine is doing.
 */
export async function onOwnClock<T>(t: TestContext, seed: number, work: () => Promise<T>): Promise<T> {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let state = seed * 2654435761;
	t.mock.method(Math, 'random', () => {
		state = (state + 0x6d2b79f5) | 0;
		let x = Math.imul(state ^ (state >>> 15), 1 | state);
		x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
		return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
	});
	const running = work();
	let finished = false;
	void running.then(() => { finished = true; }, () => { finished = true; });
	for (let turn = 0; !finished; turn++) {
		if (turn >= 200_000) throw new Error('the work did not finish');
		await new Promise<void>((resolve) => setImmediate(resolve));
		if (!finished) t.mock.timers.tick(1);
	}
	return running;
}

/** ADMIN_JOBS_QUEUE stand-in: records sends (with their delay). */
export class JobsQueue {
	sent: Array<{ body: unknown; delaySeconds?: number }> = [];
	async send(body: unknown, options?: { delaySeconds?: number }) {
		this.sent.push({ body, delaySeconds: options?.delaySeconds });
	}
}

/** Deliver at the stored due time without sleeping or changing the job row. */
export async function deliverScheduledJobs(...[batch, env, handlers, onFailed]: Parameters<typeof import('../src/lib/admin/jobs').handleAdminJobBatch>) {
	const { getJob, handleAdminJobBatch } = await import('../src/lib/admin/jobs');
	for (const msg of batch.messages) {
		const { jobId } = (msg.body as { payload: { jobId: string } }).payload;
		const due = (await getJob(env, jobId))?.nextRunAt;
		const receivedAt = due ? Math.max(Date.now(), Date.parse(due)) : Date.now();
		await handleAdminJobBatch({ messages: [msg] }, env, handlers, onFailed, () => receivedAt);
	}
}

/**
 * Deliver queued admin-job messages like the queue does (a retry is redelivered
 * with attempts + 1; after max_retries the message dead-letters). Delays are
 * not waited for.
 */
export async function drainJobs(env: { ADMIN_JOBS_QUEUE: JobsQueue }, maxDeliveries = 200): Promise<number> {
	const { ADMIN_JOB_HANDLERS } = await import('../src/lib/admin/service');
	const attempts = new Map<unknown, number>();
	let delivered = 0;
	for (; delivered < maxDeliveries && env.ADMIN_JOBS_QUEUE.sent.length; delivered++) {
		const { body } = env.ADMIN_JOBS_QUEUE.sent.shift()!;
		const n = (attempts.get(body) ?? 0) + 1;
		attempts.set(body, n);
		let retried = false;
		await deliverScheduledJobs({ messages: [{ body, attempts: n, ack() {}, retry() { retried = true; } }] }, env as never, ADMIN_JOB_HANDLERS);
		if (retried && n <= 5) env.ADMIN_JOBS_QUEUE.sent.push({ body });
	}
	return delivered;
}

/** A Secrets Store binding as a Worker has it: an RPC stub, so its method can only be called, never `.call`ed. */
export const rpcSecret = (value: string) => ({
	get: new Proxy(async () => value, {
		get(_target, property) {
			throw new TypeError(`The RPC receiver does not implement the method "${String(property)}".`);
		},
	}),
});

/** Asks for a correction of a video as the one whose it was then: only its owner may, and it can change hands. */
export async function askAsOwner<T>(env: any, id: string, userId: string, ask: () => Promise<T>): Promise<T> {
	const now = await (await env.videos.get(id)).text();
	await env.videos.put(id, JSON.stringify({ ...JSON.parse(now), userId, channelId: undefined }));
	try {
		return await ask();
	} finally {
		await env.videos.put(id, now);
	}
}
