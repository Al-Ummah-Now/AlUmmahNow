/** The real TUS router and gate in workerd, for test/slow-uploads.spec.ts. The caller is always `alice`. */
import { Hono } from 'hono';
import { createTusRouter } from '../../src/endpoints/video/tus/tusProxy';

export { TusUploadGate } from '../../src/endpoints/video/tus/tusProxy';

const app = new Hono();
app.use('*', async (c, next) => {
	// As the sign-in check does: a token is read when a request starts
	if (Date.now() > Number(c.req.header('X-Test-Token-Until') ?? Infinity)) {
		// Read away: here an answer to an unread body can end the connection before it arrives
		await c.req.raw.arrayBuffer();
		return c.body(null, 401);
	}
	c.set('userId' as never, 'alice' as never);
	c.set('auth' as never, { userId: 'alice' } as never);
	await next();
});
app.route('/api/videos/tus', createTusRouter());
export default app;
