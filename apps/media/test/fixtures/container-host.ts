/**
 * The real Transcoder on the real @cloudflare/containers class, on a stand-in for the platform:
 * Durable Object storage (with SQLite schedules and alarms), and a container that starts, answers and
 * stops as the test says. Alarms run when the test runs them, so hours pass in milliseconds.
 */
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

registerHooks({
	resolve(specifier, context, next) {
		if (specifier !== 'cloudflare:workers') return next(specifier, context);
		return { url: pathToFileURL(join(__dirname, 'cloudflare-workers.cjs')).href, shortCircuit: true, format: 'commonjs' };
	},
});

// The runtime's own stream, which the container class uses to count open answers
(globalThis as any).IdentityTransformStream ??= TransformStream;
// The runtime's stream for a body of known length (uploads.ts)
(globalThis as any).FixedLengthStream ??= class extends TransformStream {
	constructor() {
		super();
	}
};

export const NO_INSTANCE = 'there is no container instance that can be provided to this durable object, try again later';

type Answer = (req: Request) => Response | Promise<Response>;

/** What the platform gives this object when it asks for a container. */
export interface Platform {
	/** False: no instance to give (capacity) */
	capacity: boolean;
	/** The job server in the container */
	answer: Answer;
}

export class FakeContainer {
	running = false;
	starts = 0;
	private exit: { resolve(): void; reject(e: Error): void } | null = null;
	private refused = false;
	constructor(private readonly platform: Platform) {}
	start() {
		this.starts++;
		this.refused = !this.platform.capacity;
		this.running = !this.refused;
	}
	monitor(): Promise<void> {
		if (this.refused) return new Promise((_, reject) => setTimeout(() => reject(new Error(NO_INSTANCE)), 1));
		return new Promise((resolve, reject) => {
			this.exit = { resolve, reject };
		});
	}
	getTcpPort() {
		return {
			fetch: async (input: string | Request, init?: RequestInit) => {
				if (!this.running) throw new Error('the container is not running, consider calling start()');
				const req = input instanceof Request ? input : new Request(input, init);
				if (req.url.includes('containerstarthealthcheck') || new URL(req.url).pathname.endsWith('/ping')) return new Response('ok');
				return Object.assign(await this.platform.answer(req), { webSocket: null });
			},
		};
	}
	async interceptOutboundHttp() {}
	async interceptAllOutboundHttp() {}
	signal() {
		this.end();
	}
	async destroy() {
		this.end();
	}
	/** The process or its host ends: `error` as the runtime words it, none for a plain exit */
	end(error?: string) {
		this.running = false;
		const exit = this.exit;
		this.exit = null;
		if (error) exit?.reject(new Error(error));
		else exit?.resolve();
	}
}

export function fakeBucket() {
	const objects = new Map<string, Uint8Array>();
	/** Multipart uploads that are open: id → key and parts */
	const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
	let nextUpload = 0;
	const upload = (key: string, uploadId: string) => {
		const open = () => {
			const u = uploads.get(uploadId);
			if (!u || u.key !== key) throw new Error('The specified multipart upload does not exist. (10024)');
			return u;
		};
		return {
			key,
			uploadId,
			async uploadPart(partNumber: number, value: unknown) {
				const body = new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
				open().parts.set(partNumber, body);
				return { partNumber, etag: `e${partNumber}` };
			},
			async complete(parts: { partNumber: number }[]) {
				objects.set(key, Buffer.concat(parts.map((p) => open().parts.get(p.partNumber)!)));
				uploads.delete(uploadId);
			},
			async abort() {
				open();
				uploads.delete(uploadId);
			},
		};
	};
	return {
		objects,
		uploads,
		async createMultipartUpload(key: string) {
			uploads.set(`up${++nextUpload}`, { key, parts: new Map() });
			return upload(key, `up${nextUpload}`);
		},
		resumeMultipartUpload: upload,
		async list({ prefix = '' }: { prefix?: string } = {}) {
			return { objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: objects.get(key)!.length })), truncated: false };
		},
		async delete(keys: string | string[]) {
			for (const key of [keys].flat()) objects.delete(key);
		},
		async head(key: string) {
			const body = objects.get(key);
			return body ? { key, size: body.length } : null;
		},
		async get(key: string) {
			const body = objects.get(key);
			return body ? { key, size: body.length, body: new Response(body).body, json: async () => JSON.parse(new TextDecoder().decode(body)) } : null;
		},
		async put(key: string, value: unknown) {
			objects.set(key, new Uint8Array(await new Response(value as BodyInit).arrayBuffer()));
			return { key, size: objects.get(key)!.length };
		},
	};
}

/** One Transcoder object with its storage; `reset()` is a deploy (a new instance on the same storage). */
export async function transcoderHost(platform: Platform, name = '00000000-0000-4000-8000-000000000001', shared: Record<string, unknown> = {}) {
	const { Transcoder } = await import('../../src/transcoder');
	const kv = new Map<string, unknown>();
	const db = new DatabaseSync(':memory:');
	const container = new FakeContainer(platform);
	const events: any[] = [];
	const [MEDIA, MEDIA_PRIVATE] = [fakeBucket(), fakeBucket()];
	const id = { toString: () => (shared.TRANSCODER ? `id:${name}` : name), name, equals: () => true };
	const storage = {
		get: async (key: string) => structuredClone(kv.get(key)),
		put: async (key: string, value: unknown) => void kv.set(key, structuredClone(value)),
		delete: async (key: string) => kv.delete(key),
		setAlarm: async () => {},
		deleteAlarm: async () => {},
		sync: async () => {},
		kv: { get: (key: string) => structuredClone(kv.get(key)), put: (key: string, value: unknown) => void kv.set(key, structuredClone(value)), delete: (key: string) => kv.delete(key) },
		sql: {
			exec: (query: string, ...values: any[]) => {
				const statement = db.prepare(query);
				values = values.map((v) => (v === undefined ? null : v));
				const rows = /^\s*(SELECT|WITH)/i.test(query) ? statement.all(...values) : (statement.run(...values), []);
				return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
			},
		},
	};
	const env: any = {
		MEDIA,
		MEDIA_PRIVATE,
		INTERNAL_API_KEY: 'k',
		VIDEOS: {
			fetch: async (req: Request) => {
				events.push(await req.json());
				return new Response(null, { status: 204 });
			},
		},
		TRANSCODE_SLOTS: { idFromName: () => id, get: () => ({ renew: async () => {}, release: async () => {} }) },
		TRANSCODER: { idFromName: () => id, get: () => object },
		...shared,
	};
	const create = () =>
		new Transcoder({ id, storage, container, exports: { ContainerProxy: () => ({}) }, blockConcurrencyWhile: (fn: () => unknown) => fn(), waitUntil: () => {}, abort: () => {} } as never, env) as any;
	let object = create();
	return {
		kv,
		get object() {
			return object;
		},
		container,
		events,
		env,
		MEDIA,
		MEDIA_PRIVATE,
		job: () => object.jobState(),
		reset() {
			object = create();
			return object;
		},
		/** Run the scheduled callback that is due next, as the alarm would; false when none is left. */
		async runNext(callback?: string): Promise<string | false> {
			const row = db.prepare(`SELECT * FROM container_schedules ${callback ? 'WHERE callback = ?' : ''} ORDER BY time LIMIT 1`).get(...(callback ? [callback] : [])) as any;
			if (!row) return false;
			db.prepare('UPDATE container_schedules SET time = 0 WHERE id = ?').run(row.id);
			// Ends the wait the alarm makes while a container runs
			const waited = setInterval(() => object.resolve?.(), 5);
			try {
				await object.alarm();
			} finally {
				clearInterval(waited);
				// The wait's own timer would keep the test process for its minute
				clearTimeout(object.timeout);
			}
			return row.callback;
		},
	};
}

/**
 * Several Transcoder objects of one deployment, made as they are asked for, with the real TranscodeSlots:
 * what a long video on several containers needs. `platform(name)` is each object's container.
 */
export async function transcoderFleet(platform: (name: string) => Platform) {
	const { TranscodeSlots } = await import('../../src/slots');
	type Host = Awaited<ReturnType<typeof transcoderHost>>;
	const hosts = new Map<string, Host>();
	const idOf = (name: string) => ({ toString: () => `id:${name}`, name, equals: () => true });
	/** Calls cross the boundary as the platform's do: arguments and answers are copies */
	const stub = (name: string) => new Proxy({}, {
		get: (_, method) => (method === 'then' ? undefined : async (...args: unknown[]) => {
			const { object } = await host(name);
			return structuredClone(await object[method](...structuredClone(args)));
		}),
	});
	const kv = new Map<string, unknown>();
	const shared: Record<string, unknown> = {
		TRANSCODER: { idFromName: idOf, idFromString: (id: string) => idOf(id.slice(3)), get: (id: { name: string }) => stub(id.name) },
		GLOBAL_SETTINGS: { get: async (key: string) => (settings[key] ? { json: async () => settings[key] } : null) },
	};
	const settings: Record<string, unknown> = {};
	const slots = new TranscodeSlots({ storage: { get: async (key: string) => structuredClone(kv.get(key)), put: async (key: string, value: unknown) => void kv.set(key, structuredClone(value)) } } as never, shared as never);
	shared.TRANSCODE_SLOTS = { idFromName: () => 'global', get: () => slots };
	const making = new Map<string, Promise<Host>>();
	const host = (name: string): Promise<Host> => {
		if (!making.has(name)) {
			making.set(name, transcoderHost(platform(name), name, shared).then((made) => {
				// One storage for the deployment
				shared.MEDIA_PRIVATE ??= made.MEDIA_PRIVATE;
				hosts.set(name, made);
				return made;
			}));
		}
		return making.get(name)!;
	};
	return { host, hosts, slots, settings };
}

/** Unhandled rejections while `run` runs, as the platform would log them against the invocation. */
export async function unhandledDuring(run: () => Promise<unknown>): Promise<string[]> {
	const seen: string[] = [];
	const note = (error: unknown) => void seen.push(error instanceof Error ? error.message : String(error));
	const others = process.listeners('unhandledRejection');
	process.removeAllListeners('unhandledRejection');
	process.on('unhandledRejection', note);
	try {
		await run();
		await new Promise((resolve) => setTimeout(resolve, 20));
	} finally {
		process.off('unhandledRejection', note);
		for (const listener of others) process.on('unhandledRejection', listener);
	}
	return seen;
}

/** Timers `factor` times faster while `run` runs (the container class polls once a second). */
export async function fastTimers<T>(run: () => Promise<T>, factor = 200): Promise<T> {
	const real = globalThis.setTimeout;
	globalThis.setTimeout = ((fn: () => void, ms = 0, ...args: unknown[]) => real(fn, ms / factor, ...(args as []))) as typeof setTimeout;
	try {
		return await run();
	} finally {
		globalThis.setTimeout = real;
	}
}
