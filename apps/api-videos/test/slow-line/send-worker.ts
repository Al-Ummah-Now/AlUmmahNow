/** worker.ts with the queued send to Bunny (lib/uploads/bunny-send.ts): `POST /send/<videoId>` runs the job the upload left to its end. */
import type { Hono } from 'hono';
import { listJobs } from '../../src/lib/admin/jobs';
import { runBunnySendStep } from '../../src/lib/uploads/bunny-send';
import worker from './worker';

export { TusUploadGate } from './worker';

(worker as Hono).post('/send/:id', async (c) => {
	const env = c.env as never;
	const [job] = await listJobs(env, { targetKind: 'video', targetId: c.req.param('id') });
	let params = job!.params;
	for (let steps = 1; steps < 50; steps++) {
		const out = await runBunnySendStep(env, { targetId: job!.targetId, params }, { pieceBytes: 1_000_000, stepMs: 45_000, stepParts: 3 });
		if ('done' in out && out.done) return c.json({ steps, ...out.result });
		if (!('params' in out)) break;
		params = out.params;
	}
	return c.json({ error: 'not finished', params }, 500);
});
export default worker;
