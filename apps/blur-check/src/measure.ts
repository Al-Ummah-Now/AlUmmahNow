/** One measurement per BLUR_MEASURE_ID: when it may start, when it is over, what is kept. No Cloudflare types here, so it can be tested. */

/** The container is stopped then, whatever it does; this time is what is reserved of the spending limit (about $1.20). */
export const MEASURE_MAX_SECONDS = 3 * 3600;
export const MEASURE_TRIES = 2;
export const TICK_SECONDS = 60;
/** Looks without an answer, one a minute, before the try is given up */
const MAX_SILENT = 5;

export interface Measurement {
	id: string;
	tries: number;
	running?: { tryId: string; startedAt: number; silent: number };
	/** Why the last try ended without a result, or didn't start */
	note?: string;
	/** Seconds the container ran, all tries */
	seconds: number;
	result?: unknown;
}

export type ContainerAnswer = { state: 'running' } | { state: 'done'; result: unknown } | { state: 'failed'; error: string } | null;

export interface Host {
	load(): Promise<Measurement | undefined>;
	save(m: Measurement): Promise<void>;
	reserve(tryId: string, seconds: number): Promise<{ granted: boolean; reason?: string }>;
	settle(tryId: string, seconds: number): Promise<void>;
	start(): Promise<void>;
	/** Null: no answer */
	ask(): Promise<ContainerAnswer>;
	stop(): Promise<void>;
	/** Call tick() again after TICK_SECONDS */
	again(): Promise<void>;
	now(): number;
}

/** The cron. Starts nothing when this id has its result, used its tries, or is running. */
export async function begin(host: Host, id: string | undefined): Promise<void> {
	if (!id) return;
	const before = await host.load();
	if (before?.running) return;
	const m: Measurement = before?.id === id ? before : { id, tries: 0, seconds: 0 };
	if (m.result !== undefined || m.tries >= MEASURE_TRIES) return;
	const tryId = `measure:${id}:${m.tries + 1}`;
	const asked = await host.reserve(tryId, MEASURE_MAX_SECONDS);
	if (!asked.granted) {
		await host.save({ ...m, note: `not started: ${asked.reason ?? 'refused'}` });
		return;
	}
	// Kept before the start: a container nobody remembers would run without an end
	const next: Measurement = { ...m, tries: m.tries + 1, note: undefined, running: { tryId, startedAt: host.now(), silent: 0 } };
	await host.save(next);
	await host.again();
	try {
		await host.start();
	} catch (error) {
		await end(host, next, { note: `did not start: ${text(error)}` });
	}
}

/** Every minute while one runs. */
export async function tick(host: Host): Promise<void> {
	const m = await host.load();
	if (!m?.running) return;
	if (host.now() - m.running.startedAt >= MEASURE_MAX_SECONDS * 1000) return end(host, m, { note: 'stopped: it took too long' });
	const answer = await host.ask().catch(() => null);
	if (answer?.state === 'done') return end(host, m, { result: answer.result });
	if (answer?.state === 'failed') return end(host, m, { note: `failed: ${answer.error.slice(0, 300)}` });
	const silent = answer ? 0 : m.running.silent + 1;
	if (silent >= MAX_SILENT) return end(host, m, { note: 'stopped: no answer' });
	await host.save({ ...m, running: { ...m.running, silent } });
	await host.again();
}

async function end(host: Host, m: Measurement, how: { note?: string; result?: unknown }): Promise<void> {
	const { tryId, startedAt } = m.running!;
	// Not stopped: still counted as running, and tried again in a minute
	try {
		await host.stop();
	} catch {
		await host.again();
		return;
	}
	const seconds = Math.ceil((host.now() - startedAt) / 1000);
	// Not settled: the whole reservation stays counted
	await host.settle(tryId, seconds).catch(() => undefined);
	await host.save({ ...m, running: undefined, seconds: m.seconds + seconds, ...how });
}

const text = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);
