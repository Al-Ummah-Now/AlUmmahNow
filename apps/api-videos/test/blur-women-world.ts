/**
 * The real Worker (src/index.ts) with one video, its owner and a stranger, for the blur specs: what each
 * answer gives out is asked as an app asks it, so a protection that is not wired up fails here.
 */
import { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { FEATURE_KEYS, forgetFeatureSwitches, projectVideo, syncOwnership, syncSearchDocument } from '@al-ummah/shared-types';
import worker from '../src/index';
import { forgetBlurWomen } from '../src/lib/blur-women';
import { forgetNoVideo } from '../src/lib/media/blur-guard';
import { clearHealthCache } from '../src/lib/media/health';
import { clearMediaSettingsCache } from '../src/lib/media/settings';
import { __resetClientForTests } from '../src/lib/openauth-client';
import { clearRevocationCache } from '../src/lib/token-revocation';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ISSUER = 'https://auth.test.example';
export const HOST = 'media.qa.alummahnow.net';
export const BUNNY_HOST = 'vz-cb79844a-c5d.b-cdn.net';
export const ID = '912859ed-e618-4d04-8438-874a74a251dd';
export const CLEAR = 'aaaaaaaa11111111';
export const VEIL = { rev: 'bbbbbbbb22222222', access: 'pub' };
export const BLURRED = { rev: 'cccccccc33333333', access: 'pub' };
export const WOMEN = { of: CLEAR, veil: VEIL, result: 'women', blurred: BLURRED };
export const NO_WOMEN = { of: CLEAR, veil: VEIL, result: 'none' };
const INTERNAL_KEY = 'k'.repeat(40);
/** admin-api's call */
export const INTERNAL = { 'X-API-Key': INTERNAL_KEY };
export const media = (rev: string, file = 'master.m3u8') => `https://${HOST}/pub/${ID}/${rev}/${file}`;
const AUDIO = { rev: CLEAR, access: 'pub', master: 'master-a.m3u8', trackIds: ['orig', 'trackar01'], status: 'ready' };

let sign: (userId: string) => Promise<string>;

/** Call once at the top of a spec. */
export function useWorker(): void {
	const realFetch = globalThis.fetch;
	before(async () => {
		const { publicKey, privateKey } = await generateKeyPair('ES256');
		const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
		sign = (userId) =>
			new SignJWT({ mode: 'access', type: 'user', properties: { id: userId, email: `${userId}@test.example` } })
				.setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setIssuer(ISSUER).setAudience('client-1').setSubject(`user:${userId}`).setIssuedAt().setExpirationTime('15m').sign(privateKey);
		// The issuer's documents; nothing else leaves the test
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const { pathname } = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
			if (pathname === '/.well-known/oauth-authorization-server') return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
			if (pathname === '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
	});
	after(() => {
		globalThis.fetch = realFetch;
	});
	beforeEach(() => {
		__resetClientForTests();
		clearRevocationCache();
	});
}

export interface WorldOptions {
	/** The feature (default on) */
	on?: boolean;
	/** More of the stored video */
	more?: Record<string, unknown>;
	/** What the search index says of the check, when it is not what the record says; null: no note */
	indexed?: unknown;
}

export async function blurWorld(womenBlur: unknown, { on = true, more = {}, indexed = womenBlur }: WorldOptions = {}) {
	forgetFeatureSwitches();
	forgetBlurWomen();
	forgetNoVideo();
	clearMediaSettingsCache();
	clearHealthCache();
	const sql = new SqliteD1();
	const turn = sql.db.prepare("INSERT OR REPLACE INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES (?, ?, 1, 'admin', 'now')");
	for (const key of FEATURE_KEYS) turn.run(key, key === 'blurWomen' && !on ? 0 : 1);
	const video = videoFixture({
		id: ID, userId: 'owner', channelId: 'ch', title: 'Lesson', uploadStatus: 'ready', isPublic: true, duration: 300, width: 1920, height: 1080, allowDownloads: true,
		thumbnailUrl: media(CLEAR, 'thumb.jpg'), originalFilename: 'private-name.mov',
		r2: { status: 'ready', jobId: 'j', rev: CLEAR, access: 'pub', attempts: 1, queuedAt: 'x', result: { rungs: [], mp4: { file: 'video.mp4', bytes: 1 } } },
		audioTracks: [{ id: 'orig', language: 'en', label: 'English', kind: 'original', isDefault: true, status: 'ready' }, { id: 'trackar01', language: 'ar', label: 'Arabic', kind: 'dub', isDefault: false, status: 'ready' }],
		audioPackage: AUDIO,
		...(womenBlur ? { womenBlur } : {}), ...more,
	}) as Record<string, any>;
	const env = {
		videos: new MemoryBucket({ [ID]: video }),
		channels: new MemoryBucket({ ch: { id: 'ch', userId: 'owner', name: 'Channel', members: [], subscriptions: [], dateCreated: '2026-01-01T00:00:00Z', dateModified: '2026-01-01T00:00:00Z' } }),
		...Object.fromEntries(['profiles', 'playlists', 'subtitles', 'channel_tabs', 'MEDIA_PRIVATE', 'APP_CONFIG', 'TOKEN_REVOCATIONS'].map((name) => [name, new MemoryBucket()])),
		global_settings: new MemoryBucket(), SEARCH_DB: sql, queue: new MemoryQueue(),
		MEDIA_PUBLIC_HOST: HOST, MEDIA_SIGN_KEY: 'sign-key', bunny_hostname: BUNNY_HOST, Issuer: ISSUER, ClientId: 'client-1', ENVIRONMENT: 'qa', INTERNAL_API_KEY: INTERNAL_KEY, CORS_ORIGINS: '', LOG_LEVEL: 'error',
	} as Record<string, any>;
	const version = env.videos.uploaded.get(ID).getTime();
	const asIndexed = { ...video, womenBlur: indexed ?? undefined };
	await syncSearchDocument(sql as never, 'video', ID, asIndexed, { version });
	await syncOwnership(sql as never, 'video', ID, asIndexed, Date.now(), version);
	const pending: Promise<unknown>[] = [];
	const call = async (method: string, path: string, { as, body, headers = {} }: { as?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
		const res = await worker.fetch(
			new Request(`https://videos.test${path}`, {
				method,
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(as ? { Authorization: `Bearer ${await sign(as)}` } : {}), ...headers },
			}),
			env as never,
			{ waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as never,
		);
		const text = await res.text();
		await Promise.allSettled(pending.splice(0));
		return { status: res.status, text, body: (text.startsWith('{') ? JSON.parse(text) : null) as Record<string, any> };
	};
	return { env, video, call };
}

/** The index now says what `video` says, under the version it had. */
export function inIndex(env: Record<string, any>, video: Record<string, any>): void {
	env.SEARCH_DB.db.prepare('UPDATE search_videos SET payload = ? WHERE id = ?').run(JSON.stringify(projectVideo(video as never)!.payload), ID);
}

/** The answer names no file of the clear version. */
export function namesNoClear(answer: { text: string }, what: string): void {
	assert.ok(!answer.text.includes(CLEAR), `${what} names the clear version: ${answer.text}`);
}
