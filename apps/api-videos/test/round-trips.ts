/**
 * Counts what a request waits for, without a clock. Every call to a binding (D1, R2, KV, a secret) is held
 * until nothing else in the request can go on; then all held calls are answered at once. That is one round:
 * the calls of a round run beside each other, the next round starts only after it. A Worker far from its data
 * pays the distance once per round, so rounds are what makes a page slow (docs/operations/page-speed.md).
 */
import { setImmediate as nextTurn } from 'node:timers/promises';

export interface Trips {
	/** Calls that waited for one another: the length of the longest chain */
	rounds: number;
	/** Every call, whatever ran beside it */
	calls: number;
	/** The calls of each round, `binding.method key` */
	steps: string[][];
	/** Calls the answer did not wait for: it was complete, body included, while they were still unanswered */
	later: string[];
}

type AnyObject = Record<PropertyKey, any>;
const METHODS = new Set(['get', 'head', 'put', 'delete', 'list', 'getWithMetadata']);
/** Turns of the event loop with nothing new before a round is answered. Enough for work on this thread, however slow the machine. */
const QUIET_TURNS = 12;

/** Web Crypto answers from another thread, after any number of turns: while it works, the request can still go on. */
let cryptoAtWork = 0;
function watchCrypto(): () => void {
	const subtle = crypto.subtle as unknown as AnyObject;
	const names = ['digest', 'sign', 'verify', 'importKey', 'exportKey', 'encrypt', 'decrypt', 'deriveBits', 'deriveKey', 'generateKey'];
	const before = names.map((name) => [name, Object.getOwnPropertyDescriptor(subtle, name)] as const);
	for (const name of names) {
		const native = subtle[name];
		const watched = async (...args: unknown[]) => {
			cryptoAtWork++;
			try { return await Reflect.apply(native, subtle, args); } finally { cryptoAtWork--; }
		};
		Object.defineProperty(subtle, name, { value: watched, configurable: true, writable: true });
	}
	return () => {
		for (const [name, own] of before) {
			if (own) Object.defineProperty(subtle, name, own);
			else delete subtle[name];
		}
	};
}

export class RoundTrips {
	private held: { label: string; go: () => void }[] = [];
	private steps: string[][] = [];

	private async hold<T>(label: string, call: () => Promise<T>): Promise<T> {
		await new Promise<void>((go) => this.held.push({ label, go }));
		return call();
	}

	private statement(target: AnyObject, name: string, sql: string): AnyObject {
		const label = `${name} ${sql.replace(/\s+/g, ' ').trim().slice(0, 90)}`;
		const native = target;
		return {
			native,
			label,
			bind: (...args: unknown[]) => this.statement(target.bind(...args), name, sql),
			first: (...args: unknown[]) => this.hold(label, () => target.first(...args)),
			all: (...args: unknown[]) => this.hold(label, () => target.all(...args)),
			run: (...args: unknown[]) => this.hold(label, () => target.run(...args)),
		};
	}

	/** The binding, each of its calls held. */
	bind(name: string, binding: AnyObject): AnyObject {
		if (typeof binding.prepare === 'function') {
			return {
				prepare: (sql: string) => this.statement(binding.prepare(sql), name, sql),
				batch: (statements: AnyObject[]) => this.hold(`${name} batch of ${statements.length}: ${statements[0]?.label.slice(name.length + 1)}`, () => binding.batch(statements.map((s) => s.native ?? s))),
			};
		}
		return new Proxy(binding, {
			get: (target, prop) => {
				const value = Reflect.get(target, prop, target);
				if (typeof value !== 'function') return value;
				if (METHODS.has(prop as string)) return (...args: unknown[]) => this.hold(`${name}.${String(prop)} ${typeof args[0] === 'string' ? args[0] : ''}`.trim(), () => Reflect.apply(value, target, args));
				return value.bind(target);
			},
		});
	}

	/** The env with every storage binding held; plain values stay as they are. */
	env<E extends Record<string, unknown>>(env: E): E {
		return Object.fromEntries(Object.entries(env).map(([name, value]) => {
			const storage = value !== null && typeof value === 'object' && (typeof (value as AnyObject).get === 'function' || typeof (value as AnyObject).prepare === 'function');
			return [name, storage ? this.bind(name, value as AnyObject) : value];
		})) as E;
	}

	/** Runs `request` and answers its result with what it waited for. */
	async count<T>(request: () => Promise<T>): Promise<{ result: T } & Trips> {
		this.steps = [];
		const unwatch = watchCrypto();
		let done = false;
		const running = request().finally(() => { done = true; });
		running.catch(() => undefined);
		while (!done) {
			let known = -1;
			for (let quiet = 0; quiet < QUIET_TURNS && !done; quiet++) {
				await nextTurn();
				if (this.held.length !== known || cryptoAtWork > 0) {
					known = this.held.length;
					quiet = 0;
				}
			}
			if (done || this.held.length === 0) continue;
			const round = this.held.splice(0);
			this.steps.push(round.map((h) => h.label));
			for (const h of round) h.go();
		}
		const steps = this.steps;
		// The answer is there. What is still held it did not need, nor what comes now: work handed to waitUntil
		const later: string[] = [];
		for (let quiet = 0; quiet < 200; quiet++) {
			if (this.held.length || cryptoAtWork > 0) quiet = 0;
			for (const h of this.held.splice(0)) {
				later.push(h.label);
				h.go();
			}
			await nextTurn();
		}
		unwatch();
		return { result: await running, rounds: steps.length, calls: steps.flat().length, steps, later };
	}
}
