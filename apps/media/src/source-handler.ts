import { isTransientStorageError } from '@al-ummah/shared-types';
import { errorText, log, type Env } from './env';
import { logOriginalFailure, serveOriginal } from './originals';
import { sourceCandidates } from './videos-api';

export type SourceHandlerDeps = {
	serveOriginal: typeof serveOriginal;
	sourceCandidates: typeof sourceCandidates;
	fetch: typeof globalThis.fetch;
	chosenSource: Map<string, string>;
};

const defaultDeps: SourceHandlerDeps = {
	serveOriginal,
	sourceCandidates,
	fetch: (input, init) => globalThis.fetch(input, init),
	chosenSource: new Map<string, string>(),
};

/** Serve the kept R2 original or the first CDN/Bunny source candidate that answers. */
export async function handleSourceRequest(
	req: Request,
	env: Env,
	videoId: string,
	deps: Partial<SourceHandlerDeps> = {},
): Promise<Response> {
	const { serveOriginal: serve, sourceCandidates: candidates, fetch: fetchFn, chosenSource } = { ...defaultDeps, ...deps };
	if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method', { status: 405 });
	if (new URL(req.url).pathname === '/original') {
		// The container has pinned a kept original. Never substitute Bunny during a seek.
		const range = req.headers.get('range');
		const uploadId = req.headers.get('x-original-upload');
		if (!uploadId || !range || !/^bytes=\d+-\d+$/.test(range)) return new Response('range_required', { status: 400 });
		try {
			return (await serve(env, videoId, range, uploadId, req.signal)) ?? new Response('original_unavailable', { status: 503 });
		} catch (error) {
			logOriginalFailure(true, req.signal, 'manifest', error);
			return new Response('original_unavailable', { status: isTransientStorageError(error) ? 503 : 500 });
		}
	}
	// Our own kept original first (docs/media-delivery/ORIGINALS.md): no wait for Bunny, full quality
	let originalError: unknown = null;
	const own = await serve(env, videoId, req.headers.get('range'), undefined, req.signal).catch((error) => {
		originalError = error;
		log.warn('[Transcoder] Kept original unreadable; using Bunny', { videoId, error: errorText(error) });
		return null;
	});
	if (own) return own;
	const urls = await candidates(env, videoId);
	if (!urls.length) {
		if (originalError && isTransientStorageError(originalError)) {
			return new Response('source_unavailable', { status: 503 });
		}
		return new Response('source_missing', { status: 404 });
	}
	const headers = new Headers();
	const range = req.headers.get('range');
	if (range) headers.set('range', range);
	const known = chosenSource.get(videoId);
	const order = known ? [known, ...urls.filter((u) => u !== known)] : urls;
	const refused: string[] = [];
	for (const url of order) {
		const res = await fetchFn(url, { method: req.method, headers });
		if (res.status === 404 || res.status === 403) {
			refused.push(`${new URL(url).pathname.split('/').pop()}:${res.status}`);
			continue;
		}
		const file = new URL(url).pathname.split('/').pop() ?? '';
		if (!known || known !== url) {
			chosenSource.set(videoId, url);
			log.warn('[Transcoder] Source chosen', { videoId, file, refused });
		}
		// The container records which Bunny file it transcoded (result.source.file)
		const out = new Response(res.body, res);
		out.headers.set('x-media-source', file);
		return out;
	}
	// Nothing yet: the original is refused by the CDN and Bunny has not made an MP4 yet. Retryable.
	log.warn('[Transcoder] No source answered', { videoId, refused });
	return new Response('source_unavailable', { status: 404 });
}
