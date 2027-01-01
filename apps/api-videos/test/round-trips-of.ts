/** Run by round-trips.spec.ts: asks the real Worker for one path twice and prints what each answer waited for. */
import * as workerModule from '../src/index';
import { buildAndStoreHomeSnapshot } from '../src/lib/ranking/homeCache';
import { runDiscoveryRank } from '../src/lib/ranking/job';
import { libraryEnv } from './library-fixture';
import { RoundTrips } from './round-trips';

/** Web Crypto that answers late, as on a machine under load: the count must be the same. */
function slowCrypto(ms: number) {
	const subtle = crypto.subtle as any;
	for (const name of ['digest', 'sign', 'importKey']) {
		const native = subtle[name];
		subtle[name] = async (...args: unknown[]) => {
			await new Promise((resolve) => setTimeout(resolve, ms));
			return native.apply(subtle, args);
		};
	}
}

async function main(path: string, cryptoDelay: number) {
	const module = workerModule as any;
	const worker = module.default?.default ?? module.default;
	// Nothing kept at the edge: what is counted is the answer itself
	const nothing = { match: async () => undefined, put: async () => undefined, delete: async () => false };
	(globalThis as any).caches = { default: nothing, open: async () => nothing };

	const { env } = await libraryEnv({ videos: 60, channels: 6, shorts: path.startsWith('/api/shorts') });
	await env.channel_tabs.put('site-canonicals.json', JSON.stringify({ version: 1, channels: { c0: { host: 'c0.sites.test', kind: 'subdomain', locales: ['ar'] }, c1: { host: 'c1.sites.test', kind: 'custom', locales: ['ar', 'en'] } } }));
	await env.videos.put('hidden', JSON.stringify({ ...JSON.parse(env.videos.store.get('v7')), id: 'hidden', isPublic: false, visibility: 'private' }));
	await runDiscoveryRank(env as never);
	await buildAndStoreHomeSnapshot(env as never);

	if (cryptoDelay) slowCrypto(cryptoDelay);
	const trips = new RoundTrips();
	const held = trips.env(env);
	const runs = [];
	for (let i = 0; i < 2; i++) {
		const { result, rounds, steps, later } = await trips.count(async () => {
			const response = await worker.fetch(new Request(`https://api.test${path}`), held, { waitUntil() {}, passThroughOnException() {} });
			return { status: response.status, body: await response.json() };
		});
		runs.push({ ...result, rounds, steps, later });
	}
	console.log(`TRIPS ${JSON.stringify(runs)}`);
}

main(process.argv[2], Number(process.argv[3] ?? 0)).then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
