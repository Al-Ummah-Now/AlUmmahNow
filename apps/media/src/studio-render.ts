import { reportNeedsAction, studioExportFailureKey, studioExportFileKey, studioExportSpecKey, type StudioExportSpec, type StudioRenderJob } from '@al-ummah/shared-types';
import { errorText, log, type Env } from './env';
import { readTranscodeLimit, SLOT_WAIT_SECONDS, slotsOf } from './slot-state';

export const MAX_STUDIO_RENDER_STARTS = 4;

export function studioRenderDecision(status: string, starts: number) {
	if (status === 'running' || status === 'ready') return status;
	if (starts >= MAX_STUDIO_RENDER_STARTS) return 'failed';
	return status === 'failed' ? 'reset' : 'start';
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
	const instance = `studio:${videoId}:${exportId}${runId ? `:${runId}` : ''}`;
	const failureKey = studioExportFailureKey(videoId, exportId, runId);
	try {
		const [file, spec, failed] = await Promise.all([
			env.MEDIA_PRIVATE.head(studioExportFileKey(videoId, exportId)),
			env.MEDIA_PRIVATE.get(studioExportSpecKey(videoId, exportId)),
			env.MEDIA_PRIVATE.head(failureKey),
		]);
		if (file || !spec || failed || (await spec.json<Pick<StudioExportSpec, 'runId'>>()).runId !== runId) {
			await slotsOf(env).release(instance, exportId);
			msg.ack();
			return;
		}
		const slot = await slotsOf(env).acquire(instance, exportId, await readTranscodeLimit(env));
		if (!slot.granted) return repeat(msg, env);
		const stub = env.TRANSCODER.get(env.TRANSCODER.idFromName(instance));
		const result = await stub.renderStudioExport(msg.body);
		if (result === 'running') return repeat(msg, env);
		if (result === 'failed') {
			await failStudioRender(msg, env, instance, failureKey, 'Render restart limit reached', ctx);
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
