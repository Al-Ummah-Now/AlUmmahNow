import { CardSlideLimitError } from '../lib/cards/paginate';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../base/types';
import { cardsConfigured } from '../endpoints/community/cards';
import { getJob } from '../lib/admin/jobs';
import { communityPostAccess, postAccessError } from '../lib/community/post-access';
import { CARD_JOB, cardRequest, enqueueCard, flagCardPublishFailed, previewCard } from '../lib/cards/publish';

const app = new Hono<{ Bindings: AppBindings }>();
const id = /^[\w-]{1,128}$/u;
app.use('/:userId/:channelId/*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  if (!id.test(c.req.param('userId')) || !id.test(c.req.param('channelId'))) return c.notFound();
  return next();
});

app.get('/:userId/:channelId/availability', async (c) => {
  const { userId, channelId } = c.req.param();
  const access = await communityPostAccess(c.env.channels, channelId, userId);
  return c.json({ enabled: cardsConfigured(c.env) && access.ok && access.channel.userId === userId });
});

app.post('/:userId/:channelId/:action', async (c) => {
  const { userId, channelId, action } = c.req.param();
  if (action !== 'preview' && action !== 'publish') return c.notFound();
  const access = await communityPostAccess(c.env.channels, channelId, userId);
  if (access.ok === false) return postAccessError(c, access);
  const { channel } = access;
  if (channel.userId !== userId) return c.json({ error: 'You cannot post on this channel' }, 403);
  const origin = c.env.CARD_PUBLIC_ORIGIN;
  if (!origin || !cardsConfigured(c.env)) return c.json({ error: 'cards_unavailable' }, 503);
  const input = cardRequest.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'invalid_request' }, 400);
  if (action === 'preview') {
    try {
      return c.json(await previewCard(c.env, channel, userId, input.data));
    } catch (error) {
      if (error instanceof CardSlideLimitError) return c.json({ error: 'card_slide_limit', limit: error.limit }, 422);
      return c.json({ error: 'card_preview_unavailable' }, 503);
    }
  }
  const job = await enqueueCard(c.env, channelId, userId, { ...input.data, origin });
  if (job.status === 'failed') flagCardPublishFailed(c.env, job, job.lastError ?? 'Card could not be queued');
  return c.json({ id: job.id, postId: job.params.id, status: job.status }, 202);
});

app.get('/:userId/:channelId/jobs/:jobId', async (c) => {
  const { userId, channelId, jobId } = c.req.param();
  if (!z.uuid().safeParse(jobId).success || !c.env.SEARCH_DB) return c.notFound();
  const job = await getJob(c.env, jobId);
  if (!job || job.kind !== CARD_JOB || job.actorId !== userId || job.targetId !== channelId) return c.notFound();
  return c.json({ id: job.id, postId: job.params.id, status: job.status });
});

export default app;
