/**
 * One collaboration, from the invited channel's side (AUN-958). Base: /api/collaborations. The owner side
 * is under the video and the live stream, the lists and settings under the channel.
 */
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { CollaborationAccept, CollaborationDecline, CollaborationFetch, CollaborationWithdraw } from '../endpoints/collaboration/collaborations';
import { CollaborationAnalytics } from '../endpoints/collaboration/collaborationAnalytics';
import { CollaborationPreview, CollaborationPreviewCaptions } from '../endpoints/collaboration/collaborationPreview';

export const collaborationsRouter = fromHono(new Hono());
collaborationsRouter.get('/:id', CollaborationFetch);
collaborationsRouter.get('/:id/preview', CollaborationPreview);
collaborationsRouter.get('/:id/preview/captions/:language', CollaborationPreviewCaptions);
collaborationsRouter.get('/:id/analytics', CollaborationAnalytics);
collaborationsRouter.post('/:id/accept', CollaborationAccept);
collaborationsRouter.post('/:id/decline', CollaborationDecline);
collaborationsRouter.post('/:id/withdraw', CollaborationWithdraw);
