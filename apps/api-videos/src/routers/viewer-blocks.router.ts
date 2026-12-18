/**
 * Viewer blocks router (wiki AUN-VIEWER-BLOCKS), mounted at /api/blocked-channels, authenticated apart from /details:
 * - GET    /                 the viewer's blocks (details=true adds names and avatars)
 * - POST   /                 block { kind?, id }
 * - POST   /merge            add a signed-out device's list { items }
 * - DELETE /:kind/:id        unblock
 * - POST   /details          names and avatars of a signed-out device's list (no sign-in)
 */
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { ViewerBlockAdd, ViewerBlockRemove, ViewerBlocksDetails, ViewerBlocksList, ViewerBlocksMerge } from '../endpoints/viewer-blocks/viewerBlocks';

const app = new Hono();

export const viewerBlocksRouter = fromHono(app);

viewerBlocksRouter.get('/', ViewerBlocksList);
viewerBlocksRouter.post('/', ViewerBlockAdd);
viewerBlocksRouter.post('/merge', ViewerBlocksMerge);
viewerBlocksRouter.post('/details', ViewerBlocksDetails);
viewerBlocksRouter.delete('/:kind/:id', ViewerBlockRemove);

export default viewerBlocksRouter;
