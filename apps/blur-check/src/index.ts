/**
 * al-ummah-now-blur-check-qa: looks for women with the models in `container/`, on our own servers.
 *
 * - Uploaded pictures that wait for their check (pictures.ts): each comes from api-videos and the answer goes back there.
 *   The container has no internet then and keeps nothing.
 * - What the check of videos costs, measured once (measure.ts): the container fetches a few openly licensed clips.
 */
import { Container } from '@cloudflare/containers';
import { objectRunsForTenant, tenantObjectEnv, withTenancy } from '@al-ummah/tenancy/worker';
import { checkPictures, type Answer, type Rest } from './pictures';
import { begin, tick, TICK_SECONDS, type ContainerAnswer, type Host, type Measurement } from './measure';

/** What the media Worker's object answers about the spending limit (apps/media/src/slots.ts) */
interface Budget {
	reserveBlur(tryId: string, kind: 'check' | 'picture', seconds: number): Promise<{ granted: boolean; reason?: string }>;
	settleBlur(tryId: string, seconds: number): Promise<void>;
}

export interface Env {
	BLUR_CHECK: DurableObjectNamespace<BlurCheck>;
	TRANSCODE_SLOTS: DurableObjectNamespace;
	BLUR_MEASURE_ID?: string;
	/** api-videos */
	VIDEOS: Fetcher;
	INTERNAL_API_KEY: { get(): Promise<string> } | string;
	/** When a young girl is shown: `sure` or `cant_tell` (container/check.py YOUNG). The one setting for it */
	BLUR_YOUNG_GIRLS: string;
}

export class BlurCheck extends Container<Env> {
	override defaultPort = 8080;
	override sleepAfter = '10m';
	// Here, not only at the start: a request to a container that ended starts it again with these
	override enableInternet = false;
	override envVars: Record<string, string>;
	/** A run of this object; after a restart of it the container may still be there, and is used again */
	private busy = false;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx as never, tenantObjectEnv(ctx, env));
		this.envVars = { WORK: 'pictures', BLUR_YOUNG_GIRLS: env.BLUR_YOUNG_GIRLS };
	}

	private budget(): Budget {
		return this.env.TRANSCODE_SLOTS.get(this.env.TRANSCODE_SLOTS.idFromName('blur-budget')) as unknown as Budget;
	}

	/** Always a new one: a container that still runs keeps the settings and the work it was started with */
	private async begun(startOptions?: { enableInternet: boolean; envVars: Record<string, string> }): Promise<void> {
		if (this.ctx.container?.running) await this.destroy();
		await this.startAndWaitForPorts({ startOptions, cancellationOptions: { instanceGetTimeoutMS: 60_000, portReadyTimeoutMS: 180_000, waitInterval: 1_000 } });
	}

	private host(): Host {
		const budget = this.budget();
		return {
			load: () => this.ctx.storage.get<Measurement>('measurement'),
			save: (m) => this.ctx.storage.put('measurement', m),
			reserve: (tryId, seconds) => budget.reserveBlur(tryId, 'check', seconds).catch(() => ({ granted: false, reason: 'unreadable' })),
			settle: (tryId, seconds) => budget.settleBlur(tryId, seconds),
			// For the clips
			start: () => this.begun({ enableInternet: true, envVars: { WORK: 'measure' } }),
			ask: async () => {
				if (!this.ctx.container?.running) return null;
				const res = await this.containerFetch('http://container/status', { signal: AbortSignal.timeout(20_000) });
				return res.ok ? ((await res.json()) as ContainerAnswer) : null;
			},
			stop: () => this.destroy(),
			again: async () => void (await this.schedule(TICK_SECONDS, 'tick')),
			now: () => Date.now(),
		};
	}

	begin(id: string | undefined): Promise<void> {
		return begin(this.host(), id);
	}

	tick(): Promise<void> {
		return tick(this.host());
	}

	/** The pictures that wait, one after the other. A second call while one runs does nothing. */
	async pictures(): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		const budget = this.budget();
		const key = typeof this.env.INTERNAL_API_KEY === 'string' ? this.env.INTERNAL_API_KEY : await this.env.INTERNAL_API_KEY.get();
		const api = async (path: string, init: RequestInit = {}) => {
			const res = await this.env.VIDEOS.fetch(`https://videos.internal/internal/blur-pictures/${path}`, { ...init, headers: { 'X-API-Key': key }, signal: AbortSignal.timeout(60_000) });
			if (!res.ok) throw new Error(`/${path.split('?')[0]} answered ${res.status}`);
			return res;
		};
		try {
			await checkPictures({
				waiting: async () => ((await (await api('waiting')).json()) as { result: { waiting: number; oldest: number | null } }).result,
				rest: () => this.ctx.storage.get<Rest>('pictures-rest'),
				keepRest: async (rest) => void (rest ? await this.ctx.storage.put('pictures-rest', rest) : await this.ctx.storage.delete('pictures-rest')),
				release: async (rev) => void (await api(`${rev}/release`, { method: 'POST' })),
				next: async () => {
					const res = await api('next', { method: 'POST' });
					return res.status === 204 ? null : { rev: res.headers.get('x-picture')!, bytes: await res.arrayBuffer() };
				},
				save: async (rev, answer) => {
					const { bytes, ...query } = { bytes: undefined, ...answer };
					await api(`${rev}/result?${new URLSearchParams(query)}`, { method: 'POST', body: bytes });
				},
				reserve: (tryId, seconds) => budget.reserveBlur(tryId, 'picture', seconds).catch(() => ({ granted: false, reason: 'unreadable' })),
				settle: (tryId, seconds) => budget.settleBlur(tryId, seconds),
				start: () => this.begun(),
				check: async (bytes): Promise<Answer> => {
					if (!this.ctx.container?.running) throw new Error('The container ended');
					const res = await this.containerFetch('http://container/picture', { method: 'POST', body: bytes, signal: AbortSignal.timeout(120_000) });
					if (res.status === 204) return { result: 'none' };
					if (res.status === 422) return { result: 'failed', reason: (await res.text()).slice(0, 200) || 'unreadable' };
					const ext = res.headers.get('x-ext');
					if (res.status !== 200 || !ext) throw new Error(`The container answered ${res.status}`);
					return { result: 'women', bytes: await res.arrayBuffer(), ext };
				},
				stop: () => this.destroy(),
				now: () => Date.now(),
				log: (text, data) => console.warn(`[BlurCheck] ${text}`, data),
			});
		} finally {
			this.busy = false;
		}
	}

	async measurement(): Promise<Measurement | null> {
		return (await this.ctx.storage.get<Measurement>('measurement')) ?? null;
	}
}

objectRunsForTenant(BlurCheck);

const measuring = (env: Env) => env.BLUR_CHECK.get(env.BLUR_CHECK.idFromName('measure'));

export default withTenancy({
	async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
		const pictures = env.BLUR_CHECK.get(env.BLUR_CHECK.idFromName('pictures'));
		// Neither waits for, or fails, the other
		const ended = await Promise.allSettled([measuring(env).begin(env.BLUR_MEASURE_ID), pictures.pictures()]);
		for (const one of ended) if (one.status === 'rejected') console.error('[BlurCheck] A run failed', String(one.reason).slice(0, 300));
	},
	async fetch(request: Request, env: Env): Promise<Response> {
		if (request.method !== 'GET' || new URL(request.url).pathname !== '/priv/_blur-measure') return new Response('Not found', { status: 404 });
		return Response.json(await measuring(env).measurement(), { headers: { 'cache-control': 'no-store' } });
	},
});
