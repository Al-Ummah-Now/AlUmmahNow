/**
 * The release specs' provider settings are one shared object that PUT replaces whole. In Local E2E
 * run 49757207342 two workers read it, then both wrote it back (GET, GET, PUT, PUT): the later write
 * dropped the other test's R2-only channel override, and that upload went to Bunny. These tests
 * replay that interleaving on a JSON file: an unlocked read-change-write loses an override, and
 * lockedUpdate (what media-providers.ts' setChannelOverride uses) keeps every one, also across
 * separate processes like Playwright's workers.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { lockedUpdate, withFileLock } from '../../../apps/web/e2e/release/settings-lock.ts';

type Settings = { channels: Record<string, unknown> };
const LOCK_MODULE = join(import.meta.dirname, '..', '..', '..', 'apps/web/e2e/release/settings-lock.ts');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A store as slow as the API round trip, so concurrent callers interleave */
function fileStore(file: string) {
	return {
		read: async (): Promise<Settings> => {
			const value = JSON.parse(readFileSync(file, 'utf8')) as Settings;
			await sleep(20);
			return value;
		},
		write: async (next: Settings) => {
			await sleep(20);
			writeFileSync(file, JSON.stringify(next));
		},
	};
}

const addChannel = (id: string) => (now: Settings): Settings => ({ ...now, channels: { ...now.channels, [id]: { ingest: ['r2'] } } });

function scratch() {
	const dir = mkdtempSync(join(tmpdir(), 'settings-lock-'));
	const file = join(dir, 'settings.json');
	writeFileSync(file, JSON.stringify({ channels: {} }));
	return { dir, file, lock: join(dir, 'settings.lock'), done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('shared provider settings: one writer at a time', () => {
	it('an unlocked read-change-write from two workers loses one channel override (the flake)', async () => {
		const s = scratch();
		try {
			const store = fileStore(s.file);
			await Promise.all(['ch_a', 'ch_b'].map(async (id) => store.write(addChannel(id)(await store.read()))));
			const channels = Object.keys((JSON.parse(readFileSync(s.file, 'utf8')) as Settings).channels);
			assert.equal(channels.length, 1, 'both read before either wrote, so the later write dropped the other');
		} finally {
			s.done();
		}
	});

	it('lockedUpdate keeps every worker\'s override', async () => {
		const s = scratch();
		try {
			const ids = ['ch_a', 'ch_b', 'ch_c', 'ch_d', 'ch_e', 'ch_f'];
			await Promise.all(ids.map((id) => lockedUpdate(s.lock, fileStore(s.file), addChannel(id))));
			assert.deepEqual(Object.keys((JSON.parse(readFileSync(s.file, 'utf8')) as Settings).channels).sort(), ids);
		} finally {
			s.done();
		}
	});

	it('holds across processes, like Playwright workers', async () => {
		const s = scratch();
		try {
			const child = (id: string) => `
				import { readFileSync, writeFileSync } from 'node:fs';
				const { lockedUpdate } = await import(${JSON.stringify(pathToFileURL(LOCK_MODULE).href)});
				const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
				const file = ${JSON.stringify(s.file)};
				await lockedUpdate(${JSON.stringify(s.lock)}, {
					read: async () => { const v = JSON.parse(readFileSync(file, 'utf8')); await sleep(20); return v; },
					write: async (next) => { await sleep(20); writeFileSync(file, JSON.stringify(next)); },
				}, (now) => ({ ...now, channels: { ...now.channels, ${JSON.stringify(id)}: { ingest: ['r2'] } } }));
			`;
			const ids = ['ch_p1', 'ch_p2', 'ch_p3', 'ch_p4'];
			await Promise.all(ids.map((id) => promisify(execFile)(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', child(id)])));
			assert.deepEqual(Object.keys((JSON.parse(readFileSync(s.file, 'utf8')) as Settings).channels).sort(), ids);
		} finally {
			s.done();
		}
	});

	it('releases the lock when the change throws, and takes over a stale lock', async () => {
		const s = scratch();
		try {
			await assert.rejects(withFileLock(s.lock, async () => { throw new Error('boom'); }), /boom/);
			assert.equal(await withFileLock(s.lock, async () => 'next', { timeoutMs: 500 }), 'next');
			// A worker that died holding it
			const { mkdirSync, utimesSync } = await import('node:fs');
			mkdirSync(s.lock);
			const old = new Date(Date.now() - 120_000);
			utimesSync(s.lock, old, old);
			assert.equal(await withFileLock(s.lock, async () => 'after stale', { timeoutMs: 500 }), 'after stale');
			// A live holder makes the next one wait, then time out
			mkdirSync(s.lock);
			await assert.rejects(withFileLock(s.lock, async () => 'never', { timeoutMs: 150 }), /Timed out/);
		} finally {
			s.done();
		}
	});
});
