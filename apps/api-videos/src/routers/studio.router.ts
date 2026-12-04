/**
 * Studio account routes (institution mode, E19 19.9): brand kit and shared assets.
 */
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { BrandKitGet, BrandKitPut, StudioAssetCreate, StudioAssetDelete, StudioAssetGet, StudioAssetsList } from '../endpoints/studio/brandKit';

import { StudioCaptionReviewDismiss, StudioExportCreate, StudioExportDownload, StudioExportGet, StudioOriginalPreview, StudioProjectGet, StudioProjectPut, StudioPublicationGet, StudioPublicationCreate, StudioSourceGet } from '../endpoints/studio/projects';

const app = new Hono();

export const studioRouter = fromHono(app);

studioRouter.get('/brand-kit', BrandKitGet);
studioRouter.put('/brand-kit', BrandKitPut);
studioRouter.get('/assets', StudioAssetsList);
studioRouter.post('/assets', StudioAssetCreate);
studioRouter.get('/assets/:assetId', StudioAssetGet);
studioRouter.delete('/assets/:assetId', StudioAssetDelete);

studioRouter.get('/projects/:videoId', StudioProjectGet);
studioRouter.put('/projects/:videoId', StudioProjectPut);
studioRouter.post('/projects/:videoId/exports', StudioExportCreate);
studioRouter.get('/projects/:videoId/exports/:exportId', StudioExportGet);
studioRouter.get('/projects/:videoId/exports/:exportId/download', StudioExportDownload);

studioRouter.get('/projects/:videoId/exports/:exportId/publish', StudioPublicationGet);
studioRouter.post('/projects/:videoId/exports/:exportId/publish', StudioPublicationCreate);

studioRouter.get('/projects/:videoId/sources/:sourceId', StudioSourceGet);
studioRouter.get('/projects/:videoId/original-preview', StudioOriginalPreview);
studioRouter.delete('/projects/:videoId/caption-timing-review', StudioCaptionReviewDismiss);

export default studioRouter;
