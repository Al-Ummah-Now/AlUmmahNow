/**
 * The check for women was wrong (docs/features/blur-women.md §Corrections), mounted at /api/blur-requests, signed in:
 * - POST /         ask for a correction of a video or a picture
 * - POST /states   what is said under the caller's own pictures
 */
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { BlurRequestAdd, BlurRequestStates } from '../endpoints/media/blurRequests';

const blurRequestsRouter = fromHono(new Hono());

blurRequestsRouter.post('/', BlurRequestAdd);
blurRequestsRouter.post('/states', BlurRequestStates);

export default blurRequestsRouter;
