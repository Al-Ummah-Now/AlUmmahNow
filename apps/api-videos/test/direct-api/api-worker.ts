/** The API's side of direct-api.spec.ts: its real caller key, brand lookup and edge-cache key, and answers of every kind. */
import { Hono } from 'hono';
import { tenantForHost } from '@al-ummah/tenancy';
import { limiterKey } from '../../src/middleware/bot-protection';
import { edgeCacheUrl } from '../../src/lib/edge-cache';

const app = new Hono<{ Bindings: { WHERE: string } }>();
app.use('*', async (c, next) => {
	await next();
	c.res.headers.set('X-Where', c.env.WHERE);
});
app.all('/echo', (c) => c.json({
	method: c.req.method, url: c.req.header('X-Asked'), headers: Object.fromEntries(c.req.raw.headers), country: (c.req.raw as { cf?: { country?: string } }).cf?.country ?? null,
	limiterKey: limiterKey(c as never), cacheKey: edgeCacheUrl(c.req.header('X-Asked')!, 'x'), knownBrand: tenantForHost(new URL(c.req.header('X-Asked')!).hostname) !== null,
}));
app.get('/moved', (c) => c.redirect('https://elsewhere.test/file', 302));
app.get('/status/:code', (c) => c.json({ error: 'no' }, Number(c.req.param('code')) as never, { 'X-Error-Ref': 'ref-1', 'Retry-After': '60' }));
app.get('/slow', async (c) => {
	await new Promise((resolve) => setTimeout(resolve, 3000));
	return c.text('late');
});
app.get('/stream', () => {
	const { readable, writable } = new TransformStream();
	void (async () => {
		const writer = writable.getWriter();
		await writer.write(new TextEncoder().encode('first '));
		await new Promise((resolve) => setTimeout(resolve, 600));
		await writer.write(new TextEncoder().encode('last'));
		await writer.close();
	})();
	return new Response(readable);
});

export default {
	fetch(request: Request, env: { WHERE: string }, ctx: ExecutionContext) {
		const as = new URL(request.url).searchParams.get('as') ?? '/none';
		// Not an answer but a broken call: what a Worker over its limits gives
		if (env.WHERE === 'binding' && as === '/broken') throw new Error('worker over its limits');
		if (as === '/broken') return new Response('ok', { headers: { 'X-Where': env.WHERE } });
		// The kind of answer picks the route; the URL the API was asked under stays readable
		const asked = new Request(new URL(as, request.url), request);
		asked.headers.set('X-Asked', request.url);
		return app.fetch(asked, env, ctx);
	},
};
