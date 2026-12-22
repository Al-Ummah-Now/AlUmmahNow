/**
 * "Not interested" router (Epic 29.11, #372), mounted at /api/not-interested, authenticated apart from /details:
 * - GET    /          the viewer's list (details=true adds each video)
 * - POST   /          mark a video { id }
 * - POST   /merge     add a signed-out device's list { ids }
 * - POST   /details   the videos of a signed-out device's list { ids } (no sign-in)
 * - DELETE /:id       suggest it again
 */
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { NotInterestedAdd, NotInterestedDetails, NotInterestedList, NotInterestedMerge, NotInterestedRemove } from '../endpoints/not-interested/notInterested';

const app = new Hono();

export const notInterestedRouter = fromHono(app);

notInterestedRouter.get('/', NotInterestedList);
notInterestedRouter.post('/', NotInterestedAdd);
notInterestedRouter.post('/merge', NotInterestedMerge);
notInterestedRouter.post('/details', NotInterestedDetails);
notInterestedRouter.delete('/:id', NotInterestedRemove);

export default notInterestedRouter;
