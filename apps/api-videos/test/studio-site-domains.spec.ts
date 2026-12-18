/**
 * Studio → Site → Domains for Windows and Linux Studio (lib/sites/studio-domains.ts): the channel's
 * owner and admins only, the host checked before it becomes part of admin-api's path, the internal key
 * and the caller's own token sent on, and admin-api's answer passed back unchanged.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { grantSite } from '../src/lib/sites/service';
import { forwardDomainsCall, hostBody, upstreamDomainsPath } from '../src/lib/sites/studio-domains';
import { sitesRouter } from '../src/routers/sites.router';
import { MemoryBucket } from './helpers';

const CH = 'ch_scholar';
function env(extra: Record<string, unknown> = {}) {
	return {
		channel_sections: new MemoryBucket(),
		channel_tabs: new MemoryBucket(),
		channels: new MemoryBucket({
			[CH]: {
				id: CH,
				name: 'Scholar',
				handle: 'scholar',
				userId: 'usr_owner',
				members: [
					{ userId: 'usr_admin', role: 'admin', addedBy: 'usr_owner', addedAt: '2026-11-01T00:00:00Z' },
					{ userId: 'usr_editor', role: 'editor', addedBy: 'usr_owner', addedAt: '2026-11-01T00:00:00Z' },
				],
			},
		}),
		SITES_ENV: 'qa',
		ADMIN_API_URL: 'https://admin-api.qa.example/',
		INTERNAL_API_KEY: 'k-internal',
		...extra,
	} as never;
}

type Sent = { url: string; method: string; headers: Record<string, string>; body?: string };
const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

function answering(status: number, body: unknown, sent: Sent[]) {
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		sent.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body: init.body as string | undefined });
		return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
	}) as typeof fetch;
}

function app() {
	const a = new Hono();
	a.use('*', async (c, next) => {
		c.set('userId' as never, (c.req.header('x-user') || undefined) as never);
		await next();
	});
	a.route('/', sitesRouter as never);
	return a;
}

const call = (e: unknown, userId: string, method: string, path: string, body?: unknown) =>
	app().request(path, { method, headers: { 'content-type': 'application/json', 'x-user': userId, authorization: 'Bearer user-token' }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }, e as never);

describe('studio site domains for apps', () => {
	it('builds admin-api paths only from a valid channel and host', () => {
		assert.equal(upstreamDomainsPath(CH, { kind: 'list' }), `/internal/site-domains/${CH}/domains`);
		assert.equal(upstreamDomainsPath(CH, { kind: 'add' }), `/internal/site-domains/${CH}/domains`);
		assert.equal(upstreamDomainsPath(CH, { kind: 'primary' }), `/internal/site-domains/${CH}/primary`);
		assert.equal(upstreamDomainsPath(CH, { kind: 'refresh', host: 'Noor.Example.org.' }), `/internal/site-domains/${CH}/domains/noor.example.org/refresh`);
		assert.equal(upstreamDomainsPath(CH, { kind: 'remove', host: 'noor.example.org' }), `/internal/site-domains/${CH}/domains/noor.example.org`);
		assert.equal(upstreamDomainsPath(CH, { kind: 'remove', host: '../admin' }), null);
		assert.equal(upstreamDomainsPath(CH, { kind: 'remove', host: 'localhost' }), null);
		assert.equal(upstreamDomainsPath('bad/../id', { kind: 'list' }), null);
		assert.equal(hostBody('{"host":"noor.example.org","extra":1}'), '{"host":"noor.example.org"}');
		assert.equal(hostBody('{"host":"a b.org"}'), null);
		assert.equal(hostBody('{"host":42}'), null);
		assert.equal(hostBody('not json'), null);
		assert.equal(hostBody(JSON.stringify({ host: 'x'.repeat(5000) })), null);
	});

	it('sends the internal key and the caller token, and passes the answer on', async () => {
		const e = env();
		await grantSite(e, CH, { slug: 'scholar-site', tier: 'white-label-domain', actor: 'adm' });
		const sent: Sent[] = [];
		const view = { success: true, result: { domains: [], hosts: [{ host: 'scholar-site.qa.alummahnow.org', kind: 'subdomain', primary: true }], primaryHost: 'scholar-site.qa.alummahnow.org', limit: 2 } };
		answering(200, view, sent);
		const res = await call(e, 'usr_admin', 'GET', `/channel/${CH}/domains`);
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), view);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		assert.equal(sent[0].url, `https://admin-api.qa.example/internal/site-domains/${CH}/domains`);
		assert.equal(sent[0].method, 'GET');
		assert.equal(sent[0].headers['X-API-Key'], 'k-internal');
		assert.equal(sent[0].headers.Authorization, 'Bearer user-token');
		assert.equal(sent[0].body, undefined);

		answering(201, { success: true, result: { domain: { host: 'noor.qa-sites.alummahnow.com', status: 'waiting_dns' } } }, sent);
		const added = await call(e, 'usr_owner', 'POST', `/channel/${CH}/domains`, { host: 'noor.qa-sites.alummahnow.com', sneaky: true });
		assert.equal(added.status, 201);
		assert.equal(sent[1].body, '{"host":"noor.qa-sites.alummahnow.com"}');

		answering(200, { success: true, result: { domain: { host: 'noor.qa-sites.alummahnow.com', status: 'live' } } }, sent);
		assert.equal((await call(e, 'usr_owner', 'POST', `/channel/${CH}/domains/noor.qa-sites.alummahnow.com/refresh`)).status, 200);
		assert.equal(sent[2].url, `https://admin-api.qa.example/internal/site-domains/${CH}/domains/noor.qa-sites.alummahnow.com/refresh`);
		assert.equal(sent[2].body, '{}');

		answering(200, view, sent);
		assert.equal((await call(e, 'usr_owner', 'DELETE', `/channel/${CH}/domains/noor.qa-sites.alummahnow.com`)).status, 200);
		assert.equal(sent[3].method, 'DELETE');
		assert.equal((await call(e, 'usr_owner', 'PUT', `/channel/${CH}/primary`, { host: 'scholar-site.qa.alummahnow.org' })).status, 200);
		assert.equal(sent[4].url, `https://admin-api.qa.example/internal/site-domains/${CH}/primary`);

		// admin-api's refusals come back as they are: a hidden feature stays hidden
		answering(404, { success: false, code: 'feature_off' }, sent);
		const off = await call(e, 'usr_owner', 'GET', `/channel/${CH}/domains`);
		assert.equal(off.status, 404);
		assert.deepEqual(await off.json(), { success: false, code: 'feature_off' });
	});

	it('refuses other roles, bad hosts and bodies before calling admin-api', async () => {
		const e = env();
		await grantSite(e, CH, { slug: 'scholar-site', tier: 'white-label-domain', actor: 'adm' });
		const sent: Sent[] = [];
		answering(200, { success: true }, sent);
		assert.equal((await call(e, 'usr_editor', 'GET', `/channel/${CH}/domains`)).status, 403);
		assert.equal((await call(e, '', 'GET', `/channel/${CH}/domains`)).status, 401);
		assert.equal((await call(e, 'usr_owner', 'DELETE', `/channel/${CH}/domains/not_a_host`)).status, 400);
		assert.equal((await call(e, 'usr_owner', 'POST', `/channel/${CH}/domains`, 'not json')).status, 400);
		assert.equal((await call(e, 'usr_owner', 'PUT', `/channel/${CH}/primary`, { host: 7 })).status, 400);
		assert.equal(sent.length, 0);
	});

	it('answers feature_off when admin-api is not wired, and 503 when it is unreachable', async () => {
		assert.deepEqual(await forwardDomainsCall({ INTERNAL_API_KEY: 'k' }, 'GET', '/x', 'Bearer t', undefined), { status: 404, body: { success: false, code: 'feature_off' } });
		assert.deepEqual(await forwardDomainsCall({ ADMIN_API_URL: 'https://a.example', INTERNAL_API_KEY: 'unset' }, 'GET', '/x', 'Bearer t', undefined), { status: 404, body: { success: false, code: 'feature_off' } });
		const down = (async () => {
			throw new Error('down');
		}) as unknown as typeof fetch;
		assert.deepEqual(await forwardDomainsCall({ ADMIN_API_URL: 'https://a.example', INTERNAL_API_KEY: 'k' }, 'GET', '/x', 'Bearer t', undefined, down), { status: 503, body: { success: false, code: 'unavailable' } });
	});
});
