#!/usr/bin/env node
/**
 * Waits until the update server offers a published app release (wiki AUN-APP-UPDATES §3.2), so a release script
 * says "available" only when an installed app can really be told about it. Plain Node 22, no dependencies.
 *
 *   wait-offered.mjs --app tools --platform windows --tag v2026.12.26 [--channel stable|beta]
 *                    [--source direct] [--api https://…] [--minutes 30]
 *
 * It asks GET /api/v1/app-config the way an installed build does, once a minute; read-only. The index follows a
 * new release within about 10 minutes and an answer may be cached for 5 more. A newer release than the tag counts too.
 *
 * Exit codes: 0 offered, 1 published but not offered in time, 2 bad usage.
 */
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { versionFromTag } from './app-release.mjs';

const DEFAULT_API = 'https://videos.api.alummahnow.net';

/** Whether version `a` is `b` or newer, by its numbers (a missing fourth part is 0) */
function atLeast(a, b) {
	const parts = (v) => v.split(/[-+]/)[0].split('.').map(Number);
	const [x, y] = [parts(a), parts(b)];
	for (let i = 0; i < 4; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
	return a.includes('-') ? a === b : true;
}

export async function waitOffered({ app, platform, tag, channel = 'stable', source = 'direct', api = DEFAULT_API, minutes = 30 }, { fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log } = {}) {
	const version = versionFromTag(tag);
	if (!version) throw new Error(`not a release tag: ${tag}`);
	const url = `${api}/api/v1/app-config?${new URLSearchParams({ app, platform, version: '0.0.1', channel, source })}`;
	let last = 'no answer';
	for (let i = 0; i <= minutes; i++) {
		if (i) await sleep(60_000);
		try {
			const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
			const latest = res.ok ? (await res.json()).update?.latestVersion : null;
			if (latest && atLeast(latest, version)) {
				log(`${tag} is offered to ${app} on ${platform}`);
				return true;
			}
			last = res.ok ? `offers ${latest ?? 'nothing'}` : `HTTP ${res.status}`;
		} catch (error) {
			last = error instanceof Error ? error.message : String(error);
		}
		if (i === 0) log(`${tag} is published, not offered yet (${last}); waiting`);
	}
	log(`${tag} is published, but not offered after ${minutes} minutes (${last}). See App config → Releases in the admin.`);
	return false;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const option = { type: 'string' };
		const { values } = parseArgs({ options: { app: option, platform: option, tag: option, channel: option, source: option, api: option, minutes: option } });
		if (!values.app || !values.platform || !values.tag) throw new Error('--app, --platform and --tag are required');
		const minutes = values.minutes === undefined ? undefined : Number(values.minutes);
		if (minutes !== undefined && !(minutes >= 0)) throw new Error('--minutes must be a number');
		process.exitCode = (await waitOffered({ ...values, minutes })) ? 0 : 1;
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 2;
	}
}
