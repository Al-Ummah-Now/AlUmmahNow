/**
 * The queue consumer's gate before a transcode starts: the admin's concurrent transcodes range,
 * autoscaled (slot-state.ts). A job with no free slot waits: its message is sent again in SLOT_WAIT_SECONDS and
 * this delivery is acked, so waiting never uses up the job's deliveries (START_MAX_DELIVERIES) and
 * never ends in the DLQ.
 */
import type { TranscodeJobMessage } from '@al-ummah/shared-types';
import { errorText, log, type Env } from './env';
import { readTranscodeLimit, SLOT_WAIT_SECONDS, slotsOf } from './slot-state';

type GateEnv = Pick<Env, 'TRANSCODE_SLOTS' | 'TRANSCODE_QUEUE' | 'GLOBAL_SETTINGS' | 'MEDIA_TRANSCODE_CEILING'>;

/** True: start the job now. False: it waits for a slot (the message is handled). */
export async function gateTranscode(msg: Message<TranscodeJobMessage>, env: GateEnv): Promise<boolean> {
	const job = msg.body;
	try {
		const range = await readTranscodeLimit(env);
		const answer = await slotsOf(env).acquire(job.videoId, job.jobId, range);
		if (answer.granted) return true;
	} catch (error) {
		log.warn('[MediaSlots] Could not take a slot; postponing the job', { videoId: job.videoId, jobId: job.jobId, error: errorText(error) });
	}
	try {
		if (!env.TRANSCODE_QUEUE) throw new Error('TRANSCODE_QUEUE is not bound');
		await env.TRANSCODE_QUEUE.send(job, { delaySeconds: SLOT_WAIT_SECONDS });
		msg.ack();
	} catch (error) {
		// Could not send it again: let the queue redeliver this one (uses a delivery, never lost)
		log.warn('[MediaSlots] Could not requeue a waiting job; retrying the delivery', { videoId: job.videoId, jobId: job.jobId, error: errorText(error) });
		msg.retry({ delaySeconds: SLOT_WAIT_SECONDS });
	}
	return false;
}
