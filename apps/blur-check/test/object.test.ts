/** The real object for the check of videos: what it asks of api-videos, the spending limit and its container. */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';

const WORKERS = `class Base { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
module.exports = { DurableObject: Base, WorkerEntrypoint: Base, env: {} };`;
registerHooks({
	resolve: (specifier, context, next) => (specifier === 'cloudflare:workers' ? { url: 'stub:workers', shortCircuit: true, format: 'commonjs' }
		: specifier === '@cloudflare/containers' ? { url: 'stub:containers', shortCircuit: true, format: 'commonjs' } : next(specifier, context)),
	load: (url, context, next) => (url === 'stub:workers' ? { format: 'commonjs', source: WORKERS, shortCircuit: true }
		: url === 'stub:containers' ? { format: 'commonjs', source: 'module.exports = { Container: class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } };', shortCircuit: true } : next(url, context)),
});

const NEXT = { videoId: 'v1', jobId: 'job-1', seconds: 60, makeSeconds: 420 };

async function world({ file = 200, startFails = false, api = {} as Record<string, number> } = {}) {
	const { BlurCheck } = await import('../src/index');
	const kv = new Map<string, unknown>();
	const w = { kv, log: [] as string[], state: 'ready', planned: [] as string[], queue: [NEXT] as (typeof NEXT)[], limit: 7200 };
	const container = { running: false };
	const say = (name: string) => async (...args: unknown[]) => void w.log.push([name, ...args].join(' '));
	const env = {
		INTERNAL_API_KEY: 'k', BLUR_YOUNG_GIRLS: 'sure',
		TRANSCODE_SLOTS: { idFromName: (name: string) => name, get: (name: string) => (assert.equal(name, 'blur-budget'), {
			reserveBlur: async (...args: unknown[]) => { await say('reserve')(...args); return { granted: true }; },
			settleBlur: say('settle'), holdBlur: say('hold'), dropBlurHold: say('unhold'), blurBudget: async () => ({ videoSeconds: w.limit }),
		}) },
		VIDEOS: { fetch: async (url: string, init: RequestInit) => {
			const { pathname, search } = new URL(url);
			const path = pathname.replace('/internal/blur-videos/', '');
			assert.equal(new Headers(init.headers).get('X-API-Key'), 'k');
			w.log.push(`${init.method ?? 'GET'} ${path}${search}`);
			if (api[path]) return new Response(null, { status: api[path] });
			if (path === 'next') { const one = w.queue.shift(); return one ? Response.json({ result: one }) : new Response(null, { status: 204 }); }
			if (path.endsWith('/wanted')) return new Response(null, { status: 204 });
			if (path.endsWith('/file')) return new Response(file === 200 ? 'film' : null, { status: file });
			if (path.endsWith('/result')) { if (init.body) w.log.push(`places ${await new Response(init.body).text()}`); return Response.json({ result: { saved: true, making: search.includes('women') } }); }
			return Response.json({ result: {} });
		} },
	};
	const object = new BlurCheck({ id: { name: 'videos' }, container, storage: { get: async (k: string) => structuredClone(kv.get(k)), put: async (k: string, v: unknown) => void kv.set(k, structuredClone(v)) } } as never, env as never);
	Object.assign(object, {
		startAndWaitForPorts: async ({ startOptions }: { startOptions: { enableInternet: boolean; envVars: Record<string, string> } }) => {
			w.log.push(`start ${startOptions.envVars.WORK} internet=${startOptions.enableInternet}`);
			if (startFails) throw new Error('no instance');
			container.running = true;
		},
		destroy: async () => { container.running = false; w.state = 'ready'; w.log.push('destroy'); },
		schedule: async (_s: number, name: string) => void w.planned.push(name),
		containerFetch: async (url: string, init?: RequestInit) => {
			const { pathname } = new URL(url);
			if (pathname === '/video') { assert.equal(await new Response(init!.body).text(), 'film'); w.state = 'running'; return new Response(null, { status: 202 }); }
			return pathname === '/places' ? new Response('{"tracks":[]}') : Response.json({ state: w.state });
		},
	});
	/** The look that was planned, at its time */
	const look = async () => { const real = Date.now; Date.now = () => real() + 61_000; try { await object.tickVideos(); } finally { Date.now = real; } };
	return { w, object, look, env };
}

describe('the object that checks videos', () => {
	it('women: the places go back, and the money for the version is kept under the name that the maker asks for', async () => {
		const { w, object, look } = await world();
		await object.videos();
		assert.deepEqual(w.log, ['POST next?max=2200', 'GET job-1/wanted?file=1', `reserve video:job-1 check ${600 + 60 * 40 + 120 + 420}`, 'start video internet=false', 'GET job-1/file']);
		assert.deepEqual(w.planned, ['tickVideos']);
		w.log.length = 0;
		w.state = 'women';
		await look();
		assert.match(w.log.join('\n'), /^hold women-of:v1 420\nPOST job-1\/result\?result=women&used=\d+\nplaces \{"tracks":\[\]\}\ndestroy\nsettle video:job-1 \d+\nPOST next\?max=2200$/);
		assert.deepEqual(w.kv.get('videos'), {});
	});

	it('no woman: what was kept is given back', async () => {
		const { w, object, look } = await world();
		await object.videos();
		w.state = 'none';
		await look();
		assert.ok(w.log.includes('unhold women-of:v1') && w.log.includes('destroy') && !w.log.some((l) => l.startsWith('hold')));
	});

	it('a file that is gone, or breaks off, is told as its failure; a container that does not start is not', async () => {
		const gone = await world({ api: { 'job-1/wanted': 410 } });
		await gone.object.videos();
		assert.ok(!gone.w.log.some((l) => /^(start|reserve)/.test(l)) && gone.w.log.some((l) => l.startsWith('POST job-1/result?result=failed&reason=its+file')));
		for (const file of [410, 500]) {
			const { w, object } = await world({ file });
			await object.videos();
			assert.ok(w.log.includes('destroy') && w.log.some((l) => l.startsWith('POST job-1/result?result=failed')) && !w.log.includes('POST job-1/release'), String(file));
			if (file === 410) assert.ok(w.log.some((l) => l.includes('not+there+any+more')), 'and nothing empty is handed over');
		}
		const none = await world({ startFails: true });
		await none.object.videos();
		assert.ok(none.w.log.includes('POST job-1/release') && !none.w.log.some((l) => l.includes('/result')));
	});

	it('the cron begins the videos, also when the others fail', async () => {
		const { default: worker } = await import('../src/index');
		const began: string[] = [];
		const env = { BLUR_CHECK: { idFromName: (name: string) => name, get: (name: string) => ({
			videos: async () => void began.push(name), pictures: async () => { began.push(name); throw new Error('x'); }, begin: async () => void began.push(name),
		}) } };
		const error = console.error;
		console.error = () => undefined;
		try {
			await worker.scheduled({} as never, env as never);
		} finally {
			console.error = error;
		}
		assert.deepEqual(began.sort(), ['measure', 'pictures', 'videos']);
	});
});
