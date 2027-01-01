/**
 * al-ummah-now-blur-check-qa: runs the check of videos for women (container/check.py) on our own servers to
 * measure what it costs. It touches no video of anybody: the container fetches a few openly licensed clips.
 */
import { Container } from '@cloudflare/containers';
import { objectRunsForTenant, tenantObjectEnv, withTenancy } from '@al-ummah/tenancy/worker';
import { begin, tick, TICK_SECONDS, type ContainerAnswer, type Host, type Measurement } from './measure';

/** What the media Worker's object answers about the spending limit (apps/media/src/slots.ts) */
interface Budget {
	reserveBlur(tryId: string, kind: 'check' | 'veil', seconds: number): Promise<{ granted: boolean; reason?: string }>;
	settleBlur(tryId: string, seconds: number): Promise<void>;
}

export interface Env {
	BLUR_CHECK: DurableObjectNamespace<BlurCheck>;
	TRANSCODE_SLOTS: DurableObjectNamespace;
	BLUR_MEASURE_ID?: string;
}

export class BlurCheck extends Container<Env> {
	override defaultPort = 8080;
	override sleepAfter = '10m';
	// For the clips
	override enableInternet = true;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx as never, tenantObjectEnv(ctx, env));
	}

	private host(): Host {
		const budget = this.env.TRANSCODE_SLOTS.get(this.env.TRANSCODE_SLOTS.idFromName('blur-budget')) as unknown as Budget;
		return {
			load: () => this.ctx.storage.get<Measurement>('measurement'),
			save: (m) => this.ctx.storage.put('measurement', m),
			reserve: (tryId, seconds) => budget.reserveBlur(tryId, 'check', seconds).catch(() => ({ granted: false, reason: 'unreadable' })),
			settle: (tryId, seconds) => budget.settleBlur(tryId, seconds),
			start: () => this.startAndWaitForPorts({ cancellationOptions: { instanceGetTimeoutMS: 60_000, portReadyTimeoutMS: 180_000, waitInterval: 1_000 } }),
			ask: async () => {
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

	async measurement(): Promise<Measurement | null> {
		return (await this.ctx.storage.get<Measurement>('measurement')) ?? null;
	}
}

objectRunsForTenant(BlurCheck);

const measuring = (env: Env) => env.BLUR_CHECK.get(env.BLUR_CHECK.idFromName('measure'));

export default withTenancy({
	async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
		await measuring(env).begin(env.BLUR_MEASURE_ID);
	},
	async fetch(request: Request, env: Env): Promise<Response> {
		if (request.method !== 'GET' || new URL(request.url).pathname !== '/priv/_blur-measure') return new Response('Not found', { status: 404 });
		return Response.json(await measuring(env).measurement(), { headers: { 'cache-control': 'no-store' } });
	},
});
