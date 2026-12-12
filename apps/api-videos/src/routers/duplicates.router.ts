import { fromHono } from 'chanfana';
import { Hono } from 'hono';
import { DuplicateJobStatus, DuplicatePlaylistEntries, DuplicatePlaylistRemove } from '../endpoints/duplicates/collection';

import { DuplicateDismiss, DuplicateGroupDetail, DuplicateGroupsList, DuplicateKeep, DuplicateScanStart } from '../endpoints/duplicates/groups';

import {
  DuplicateBulkPreview, DuplicateBulkRemove, DuplicateGroupRemove, DuplicateResolve, DuplicateTrashList, DuplicateTrashRestore,
} from '../endpoints/duplicates/removal';

const app = new Hono();
const duplicatesRouter = fromHono(app);

duplicatesRouter.get('/playlists/:collectionType/:collectionId/entries', DuplicatePlaylistEntries);
duplicatesRouter.post('/playlists/:collectionType/:collectionId/remove', DuplicatePlaylistRemove);
duplicatesRouter.get('/jobs/:jobId', DuplicateJobStatus);
duplicatesRouter.get('/groups', DuplicateGroupsList);
duplicatesRouter.get('/groups/:groupId', DuplicateGroupDetail);
duplicatesRouter.post('/groups/:groupId/keep', DuplicateKeep);
duplicatesRouter.post('/groups/:groupId/dismiss', DuplicateDismiss);
duplicatesRouter.post('/scans', DuplicateScanStart);

duplicatesRouter.post('/groups/:groupId/remove', DuplicateGroupRemove);
duplicatesRouter.post('/bulk/preview', DuplicateBulkPreview);
duplicatesRouter.post('/bulk/remove', DuplicateBulkRemove);
duplicatesRouter.get('/trash', DuplicateTrashList);
duplicatesRouter.post('/trash/:videoId/restore', DuplicateTrashRestore);
duplicatesRouter.get('/resolve/:videoId', DuplicateResolve);

export default duplicatesRouter;
