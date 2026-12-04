import { reportNeedsAction, studioExportFailureKey, studioExportFileKey, studioExportSpecKey, type StudioRenderJob } from '@al-ummah/shared-types';
import { errorText, log, type Env } from './env';
import { readTranscodeLimit, SLOT_WAIT_SECONDS, slotsOf } from './slot-state';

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
	const { videoId, exportId } = msg.body;
	const instance = `studio:${videoId}:${exportId}`;
	try {
		const [file, spec, failed] = await Promise.all([
			env.MEDIA_PRIVATE.head(studioExportFileKey(videoId, exportId)),
			env.MEDIA_PRIVATE.head(studioExportSpecKey(videoId, exportId)),
			env.MEDIA_PRIVATE.head(studioExportFailureKey(videoId, exportId)),
		]);
		if (file || !spec || failed) {
			await slotsOf(env).release(instance, exportId);
			msg.ack();
			return;
		}
		const slot = await slotsOf(env).acquire(instance, exportId, await readTranscodeLimit(env));
		if (!slot.granted) return repeat(msg, env);
		const stub = env.TRANSCODER.get(env.TRANSCODER.idFromName(instance));
		const result = await stub.renderStudioExport(msg.body);
		if (result === 'running') return repeat(msg, env);
		if (result === 'failed') throw new Error('Studio export render failed');
		await slotsOf(env).release(instance, exportId);
		msg.ack();
	} catch (error) {
		if (msg.attempts < 4) {
			log.warn('[Studio export] Render step will be retried', { videoId, exportId, error: errorText(error) });
			msg.retry({ delaySeconds: SLOT_WAIT_SECONDS });
			return;
		}
		await env.MEDIA_PRIVATE.put(studioExportFailureKey(videoId, exportId), '{}');
		await slotsOf(env).release(instance, exportId);
		log.error('[Studio export] Render failed', { videoId, exportId, error: errorText(error) });
		reportNeedsAction('api-videos', env, ctx, { key: `studio-export:${exportId}`, source: 'processing', title: 'Studio export failed',
			itemType: 'video', itemId: videoId,
		});
		msg.ack();
	}
}
