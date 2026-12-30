import {
	reportNeedsAction, STUDIO_EXPORT_LINE, STUDIO_EXPORT_ORDER, STUDIO_EXPORTS_PER_CHANNEL, studioExportFailureKey, studioExportFileKey, studioExportHeartbeatKey,
	studioExportReplacedKey, studioExportSpecKey, studioNewestExportKey,
	 type StudioExportSpec, type StudioRenderJob,
} from '@al-ummah/shared-types';
import { errorText, log, type Env } from './env';
import { readTranscodeLimit, SLOT_WAIT_SECONDS, slotsOf, STUDIO_LINE } from './slot-state';

export const MAX_STUDIO_RENDER_STARTS = 4;
/** An export that finds no container for this long is failed and raised with the admin. */
export const STUDIO_CAPACITY_WAIT_MS = 2 * 60 * 60 * 1000;

export type StudioRenderOutcome = 'running' | 'ready' | 'failed' | 'capacity_full' | 'capacity_gave_up';

type RenderSource = NonNullable<StudioExportSpec['sources']>[number];

/** Index zero uses the original-source route. A render can read only its bound clip inputs. */
export async function studioClipSource(
	path: string, sources: (RenderSource | null)[], serve: (input: RenderSource) => Promise<Response>,
) {
	const match = /^\/sources\/([1-9]\d*)$/.exec(path);
	const input = match ? sources[Number(match[1])] : undefined;
	return input ? serve(input) : new Response('source outside the export', { status: 404 });
}

export function studioRenderDecision(status: string, starts: number) {
	if (status === 'running' || status === 'ready') return status;
	if (starts >= MAX_STUDIO_RENDER_STARTS) return 'failed';
	return status === 'failed' ? 'reset' : 'start';
}

/** The exported later version of this edit, if there is one. Unreadable: none, and this one goes on. */
async function laterExport(env: Env, videoId: string, order: number): Promise<string | undefined> {
	try {
		const newest = await (await env.MEDIA_PRIVATE.get(studioNewestExportKey(videoId)))?.json<{ exportId: string; order: number }>();
		return newest && newest.order > order ? newest.exportId : undefined;
	} catch (error) {
		log.warn('[Studio export] Could not read which export is the newest', { videoId, error: errorText(error) });
		return undefined;
	}
}

async function repeat(msg: Message<StudioRenderJob>, env: Env) {
	try {
		if (!env.TRANSCODE_QUEUE) throw new Error('TRANSCODE_QUEUE is not bound');
		await env.TRANSCODE_QUEUE.send(msg.body, { delaySeconds: SLOT_WAIT_SECONDS });
		msg.ack();
	} catch (error) {
		log.warn('[Studio export] Status check will be retried', { exportId: msg.body.exportId, error: errorText(error) });
		msg.retry({ delaySeconds: SLOT_WAIT_SECONDS });
	}
}

export async function handleStudioRender(msg: Message<StudioRenderJob>, env: Env, ctx?: ExecutionContext) {
	const { videoId, exportId, runId } = msg.body;
	const instanceName = (run?: string | null) => `studio:${videoId}:${exportId}${run ? `:${run}` : ''}`;
	const instance = instanceName(runId);
	const stubFor = (name: string) => env.TRANSCODER.get(env.TRANSCODER.idFromName(name));
	const failureKey = studioExportFailureKey(videoId, exportId, runId);
	try {
		const [file, spec, failed] = await Promise.all([
			env.MEDIA_PRIVATE.head(studioExportFileKey(videoId, exportId)),
			env.MEDIA_PRIVATE.get(studioExportSpecKey(videoId, exportId)),
			env.MEDIA_PRIVATE.head(failureKey),
		]);
		const claim = await spec?.json<StudioExportSpec>();
		if (!spec || !claim || claim.runId !== runId) {
			await stubFor(instance).cancelStudioExport();
			await slotsOf(env).release(instance, exportId);
			msg.ack();
			return;
		}
		if (file || failed) {
			await slotsOf(env).release(instance, exportId);
			msg.ack();
			return;
		}
		await env.MEDIA_PRIVATE.put(studioExportHeartbeatKey(videoId, exportId, runId), '{}');
		if (claim.supersedes?.length) {
			for (const superseded of claim.supersedes) {
				const previous = instanceName(superseded);
				await stubFor(previous).cancelStudioExport();
				await slotsOf(env).release(previous, exportId);
			}
			delete claim.supersedes;
			const cleared = await env.MEDIA_PRIVATE.put(studioExportSpecKey(videoId, exportId), JSON.stringify(claim), {
				onlyIf: { etagMatches: spec.etag }, httpMetadata: spec.httpMetadata, customMetadata: spec.customMetadata,
			});
			if (!cleared) return repeat(msg, env);
		}
		const channel = spec.customMetadata?.[STUDIO_EXPORT_LINE];
		const later = channel ? await laterExport(env, videoId, Number(spec.customMetadata?.[STUDIO_EXPORT_ORDER])) : undefined;
		const slot = await slotsOf(env).acquire(instance, exportId, await readTranscodeLimit(env), channel
			? { key: STUDIO_LINE + channel, max: STUDIO_EXPORTS_PER_CHANNEL, replaced: !!later } : undefined);
		if (slot.reason === 'replaced') {
			// Whoever asks for this export gets the newer one (api-videos lib/studio/projects.ts). Not a failure
			await env.MEDIA_PRIVATE.put(studioExportReplacedKey(videoId, exportId), JSON.stringify({ by: later }));
			await stubFor(instance).cancelStudioExport();
			msg.ack();
			return;
		}
		if (!slot.granted) return repeat(msg, env);
		const stub = stubFor(instance);
		const result = await stub.renderStudioExport(msg.body);
		if (result === 'running' || result === 'capacity_full') return repeat(msg, env);
		if (result === 'failed') {
			await failStudioRender(msg, env, instance, failureKey, 'Render restart limit reached', ctx);
		} else if (result === 'capacity_gave_up') {
			await failStudioRender(msg, env, instance, failureKey, 'No container was free for two hours', ctx);
		} else {
			await slotsOf(env).release(instance, exportId);
			msg.ack();
		}
	} catch (error) {
		if (msg.attempts < 4) {
			log.warn('[Studio export] Render step will be retried', { videoId, exportId, error: errorText(error) });
			msg.retry({ delaySeconds: SLOT_WAIT_SECONDS });
			return;
		}
		await failStudioRender(msg, env, instance, failureKey, errorText(error), ctx);
	}
}

async function failStudioRender(msg: Message<StudioRenderJob>, env: Env, instance: string, failureKey: string, error: string, ctx?: ExecutionContext) {
	const { videoId, exportId } = msg.body;
	await env.MEDIA_PRIVATE.put(failureKey, '{}');
	await slotsOf(env).release(instance, exportId);
	log.error('[Studio export] Render failed', { videoId, exportId, error });
	reportNeedsAction('api-videos', env, ctx, { key: `studio-export:${exportId}`, source: 'processing', title: 'Studio export failed',
		itemType: 'video', itemId: videoId,
	});
	msg.ack();
}
