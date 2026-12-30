/** The website's side of direct-api.spec.ts: the real switch (apps/web/src/lib/http/direct-api.ts) around plain fetches. */
import { runWithDirectApi } from '../../../web/src/lib/http/direct-api';

export default {
	/** `path` is the kind of answer wanted; it is asked for on a path that goes directly, unless `at` names another */
	async fetch(request: Request, env: Record<string, unknown>): Promise<Response> {
		const ask = await request.json() as { path: string; at?: string; method?: string; headers?: Record<string, string>; redirect?: RequestRedirect; abortMs?: number; asRequest?: boolean; host?: string };
		const url = `https://${ask.host ?? 'api.test'}${ask.at ?? '/api/categories'}?as=${encodeURIComponent(ask.path)}`;
		const init: RequestInit = { method: ask.method, headers: ask.headers, redirect: ask.redirect, cache: 'no-store', ...(ask.abortMs ? { signal: AbortSignal.timeout(ask.abortMs) } : {}) };
		return runWithDirectApi(request, env, async () => {
			const started = Date.now();
			try {
				const response = ask.asRequest ? await fetch(new Request(url, init)) : await fetch(url, init);
				const headersAfter = Date.now() - started;
				const text = await response.text();
				return Response.json({ status: response.status, headers: Object.fromEntries(response.headers), text, url: response.url, headersAfter, endedAfter: Date.now() - started });
			} catch (error) {
				return Response.json({ error: (error as Error).name, endedAfter: Date.now() - started });
			}
		});
	},
};
