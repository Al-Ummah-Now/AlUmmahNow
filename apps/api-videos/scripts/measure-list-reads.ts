/**
 * What the lists of Shorts and videos wait for: storage rounds, reads and time of one request, from a new isolate.
 *
 *   npx tsx --conditions=import scripts/measure-list-reads.ts
 *
 * Delays as in production's slow request lines of 2027-01-01: an R2 read 150 to 550 ms, a D1 query 80 to 160 ms, six
 * at a time. `first visit`: nothing kept in the location; `next visit`: the whole answers kept for 30 and 60 s are over.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { installColoCache, listWorld, pagesExpire, type ListWorld } from '../test/list-world';

// Even spread over the range, the same on every run
const spread = (n: number) => ((n * 7919) % 101) / 100;
const delays = { connections: 6, of: (kind: 'r2' | 'd1', n: number) => (kind === 'd1' ? 80 + 80 * spread(n) : 150 + 400 * spread(n)) };

const PAGES: { name: string; path: string; as?: string; rails?: number; meanwhile?: (world: ListWorld, visit: number) => Promise<void> }[] = [
	{ name: 'Shorts, first 12', path: '/api/shorts?limit=12' },
	{ name: 'Shorts after one', path: '/api/shorts?after=s05&limit=12' },
	{ name: 'Videos, first 12', path: '/api/videos?limit=12' },
	{ name: 'Videos, signed in', path: '/api/videos?limit=12', as: 'viewer' },
	{ name: 'Videos of a channel', path: '/api/videos?limit=12&channelId=c1' },
	{ name: 'Home rows', path: '/api/discovery/home?limit=8' },
	// As in production on 2027-01-01, 07:26 to 07:46 UTC: 200 videos imported before each visit; a release before the first
	{ name: 'Home, import running', path: '/api/discovery/home?limit=12', rails: 30, meanwhile: (world, visit) => world.importVideos(200, visit * 200) },
	{ name: 'Home after a release', path: '/api/discovery/home?limit=12', rails: 30, meanwhile: async (world, visit) => { if (!visit) await world.release('next'); } },
	{ name: 'Shorts, import running', path: '/api/shorts?limit=12', meanwhile: (world, visit) => world.importVideos(200, visit * 200) },
	{ name: 'Videos, import running', path: '/api/videos?limit=12', meanwhile: (world, visit) => world.importVideos(200, visit * 200) },
];

/** One page, in a process of its own: what an isolate keeps is module state, and the pages can wait side by side. */
async function measure(page: (typeof PAGES)[number]) {
	const rows: Record<string, unknown>[] = [];
	const print = console.log;
	// The Worker's log of each decision is not what is measured
	for (const level of ['log', 'info', 'warn'] as const) console[level] = () => undefined;
	const options = { shorts: 40, videos: page.rails ? page.rails * 4 : 60, rails: page.rails ?? page.path.includes('discovery') };
	const counted = installColoCache();
	const world = await listWorld(options);
	const visits = [];
	for (let i = 0; i < 2; i++) {
		await page.meanwhile?.(world, i);
		visits.push(await world.get(page.path, page.as));
		pagesExpire(counted);
	}
	const timed = installColoCache();
	const slow = await listWorld(options);
	for (const [i, { rounds, reads }] of visits.entries()) {
		const of = (prefix: string) => reads.filter((read) => read.startsWith(prefix)).length;
		await page.meanwhile?.(slow, i);
		const ms = await slow.time(page.path, delays, page.as);
		pagesExpire(timed);
		rows.push({ page: page.name, visit: i ? 'next' : 'first', ms, rounds, calls: reads.length, videos: of('videos.'), channels: of('channels.'), profiles: of('profiles.'), settings: of('global_settings.'), d1: of('SEARCH_DB') });
	}
	print(JSON.stringify(rows));
}

const chosen = PAGES.find((page) => page.name === process.argv[2]);
const run = promisify(execFile);
if (chosen) void measure(chosen);
else void Promise.all(PAGES.map((page) => run(process.execPath, [...process.execArgv, __filename, page.name]))).then((all) => console.table(all.flatMap(({ stdout }) => JSON.parse(stdout))));
