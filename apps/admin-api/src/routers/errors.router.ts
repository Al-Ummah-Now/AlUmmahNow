import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import {
  ErrorCounts,
  ErrorQueue,
  ErrorFacets,
  ErrorGroupAddNote,
  ErrorGroupGet,
  ErrorGroupList,
  ErrorGroupUpdate,
  ErrorRefLookup,
  ErrorTestGroupDelete,
  ErrorActionRetry,
  ErrorActionUpdate,
  ErrorDiagnosticGet,
  ErrorCauseList,
  ErrorCauseRetry,
  ErrorCauseUpdate,
} from '../endpoints/errors/ErrorsAdmin';

const app = new Hono();
const errorsRouter = fromHono(app, { base: '' });

// Errors page (admin-web /errors)
errorsRouter.get('/groups', ErrorGroupList);
errorsRouter.get('/counts', ErrorCounts);
// Action needed / History tabs (docs/admin/QUEUES.md)
errorsRouter.get('/queue', ErrorQueue);
errorsRouter.get('/facets', ErrorFacets);
errorsRouter.get('/refs/:ref', ErrorRefLookup);
errorsRouter.get('/diagnostics/:ref', ErrorDiagnosticGet);
errorsRouter.get('/groups/:id', ErrorGroupGet);
errorsRouter.patch('/groups/:id', ErrorGroupUpdate);
errorsRouter.post('/groups/:id/notes', ErrorGroupAddNote);
errorsRouter.delete('/test-groups/:ref', ErrorTestGroupDelete);
errorsRouter.post('/actions/:id/retry', ErrorActionRetry);
// Needs action by cause (#2198): the tab's list, Retry all and Dismiss all
errorsRouter.get('/causes', ErrorCauseList);
errorsRouter.post('/causes/retry', ErrorCauseRetry);
errorsRouter.patch('/causes', ErrorCauseUpdate);
errorsRouter.patch('/actions/:id', ErrorActionUpdate);

export default errorsRouter;
