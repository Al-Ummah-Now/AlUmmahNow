/**
 * The mounted app (src/index.ts) with signed-in people, two channels with teams and a video, for the specs of
 * channel collaborations (AUN-958). Import it and call useCollaborationsApp() once at the top of the spec.
 */
import { after, before, beforeEach } from 'node:test';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { syncOwnership, type SearchDb } from '@al-ummah/shared-types';
import worker from '../src/index';
import { __resetClientForTests } from '../src/lib/openauth-client';
import { clearRevocationCache } from '../src/lib/token-revocation';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const ISSUER = 'https://auth.test.example';
export const DAY = 86_400_000;
let sign: (userId: string) => Promise<string>;
let realFetch: typeof fetch;

export function useCollaborationsApp(): void {
	before(async () => {
		const { publicKey, privateKey } = await generateKeyPair('ES256');
		const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
		sign = (userId) =>
			new SignJWT({ mode: 'access', type: 'user', properties: { id: userId, email: `${userId}@test.example` } })
				.setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setIssuer(ISSUER).setAudience('client-1').setSubject(`user:${userId}`).setIssuedAt().setExpirationTime('15m').sign(privateKey);
		realFetch = globalThis.fetch;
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

export const channel = (id: string, userId: string, extra: Record<string, unknown> = {}) => ({ id, userId, name: `Name ${id}`, handle: id, dateCreated: '2026-01-01T00:00:00Z', dateModified: '2026-01-01T00:00:00Z', subscriptions: [], members: [], ...extra });
const TEAM = [{ userId: 'editor', role: 'editor' }, { userId: 'mod', role: 'moderator' }, { userId: 'boss', role: 'admin' }];

export async function setup(options: { on?: boolean } = {}) {
	const sql = new SqliteD1();
	const db = sql as unknown as SearchDb;
	sql.db.prepare("INSERT INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('collaborations', ?, 1, 'admin', 'now')").run(options.on === false ? 0 : 1);
	const channels = new MemoryBucket({
		a: channel('a', 'owner', { members: TEAM }),
		b: channel('b', 'bee', { members: [{ userId: 'bee-admin', role: 'admin' }, { userId: 'bee-editor', role: 'editor' }] }),
		c: channel('c', 'cee'),
		d: channel('d', 'dee'),
		mine: channel('mine', 'owner'),
	});
	const videos = new MemoryBucket();
	const notifications = createSqliteD1();
	const env = { SEARCH_DB: sql, NOTIFICATIONS_DB: notifications, channels, videos, profiles: new MemoryBucket(), global_settings: new MemoryBucket(), queue: new MemoryQueue(), Issuer: ISSUER, ClientId: 'client-1', ENVIRONMENT: 'qa', INTERNAL_API_KEY: 'k'.repeat(40), CORS_ORIGINS: '' } as Record<string, unknown>;
	let version = 1;
	const video = async (id: string, extra: Record<string, unknown> = {}, indexed = true) => {
		const record = videoFixture({ id, channelId: 'a', userId: 'owner', title: `Video ${id}`, ...extra });
		await videos.put(id, JSON.stringify(record));
		if (indexed) await syncOwnership(db, 'video', id, record, Date.now(), version++);
	};
	await video('v1');
	const pending: Promise<unknown>[] = [];
	const call = async (userId: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
		const res = await worker.fetch(
			new Request(`https://videos.test${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(userId ? { Authorization: `Bearer ${await sign(userId)}` } : {}), ...headers } }),
			env as never,
			{ waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as never,
		);
		const text = await res.text();
		await Promise.allSettled(pending.splice(0));
		const isJson = (res.headers.get('content-type') ?? '').includes('json');
		return { status: res.status, body: (isJson ? JSON.parse(text) : null) as any, text, cache: res.headers.get('cache-control') };
	};
	const read = async (id = 'v1', user = 'owner', kind = 'videos') => (await call(user, 'GET', `/api/${kind}/${id}/collaborators`)).body.data;
	const save = async (list: Array<string | { channelId: string; analytics?: boolean }>, options: { id?: string; user?: string; revision?: string; kind?: string; headers?: Record<string, string> } = {}) => {
		const { id = 'v1', user = 'owner', kind = 'videos' } = options;
		return call(user, 'PUT', `/api/${kind}/${id}/collaborators`, { revision: options.revision ?? (await read(id, 'owner', kind)).revision, collaborators: list.map((c) => (typeof c === 'string' ? { channelId: c } : c)) }, options.headers);
	};
	const rows = (where = '1') => sql.db.prepare(`SELECT id, channel_id, state, position, analytics FROM collaborations WHERE ${where} ORDER BY position, invited_at`).all() as Array<Record<string, any>>;
	return { sql, notifications, db, env, channels, videos, video, call, read, save, rows };
}
export const states = (data: any) => data.collaborators.map((c: any) => `${c.channel.id}:${c.state}`);
export const code = (res: { status: number; body: any }) => [res.status, res.body.code];
