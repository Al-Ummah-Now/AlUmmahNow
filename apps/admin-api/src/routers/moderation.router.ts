import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { ReportsList, ReportGet, ReportAction, ReportReview, ReportStats } from '../endpoints/moderation';
import { AiAnswersPut, AiCloseOutdated, AiConfigGet, AiConfigUpdate, AiFeedbackGet, AiQueueList, AiQueueSummaryGet, AiSignalGet, AiSignalMissed, AiSignalReview, AiSignalVisibility, AiSignalsList, AiUsageGet } from '../endpoints/aiModeration';
import { AppealDecide, AppealGet, AppealsList } from '../endpoints/moderationAppeals';

const app = new Hono();
const moderationRouter = fromHono(app, { base: '' });

// List and stats endpoints
moderationRouter.get('/reports', ReportsList);
moderationRouter.get('/reports/stats', ReportStats);

// Single report operations
moderationRouter.get('/reports/:reportId', ReportGet);
moderationRouter.post('/reports/:reportId/action', ReportAction);
moderationRouter.post('/reports/:reportId/review', ReportReview);

// AI-assisted moderation (Epic 28)
moderationRouter.get('/ai/signals', AiSignalsList);
// Action needed / History tabs (docs/admin/QUEUES.md)
moderationRouter.get('/ai/queue', AiQueueList);
moderationRouter.get('/ai/summary', AiQueueSummaryGet);
moderationRouter.get('/ai/signals/:id', AiSignalGet);
moderationRouter.post('/ai/signals/:id/review', AiSignalReview);
moderationRouter.post('/ai/signals/:id/visibility', AiSignalVisibility);
moderationRouter.post('/ai/signals/:id/missed', AiSignalMissed);
moderationRouter.put('/ai/answers', AiAnswersPut);
moderationRouter.post('/ai/close-outdated', AiCloseOutdated);
moderationRouter.get('/ai/feedback', AiFeedbackGet);
moderationRouter.get('/ai/config', AiConfigGet);
moderationRouter.put('/ai/config', AiConfigUpdate);
moderationRouter.get('/ai/usage', AiUsageGet);

// Appeals of authors against a hidden comment or message
moderationRouter.get('/appeals', AppealsList);
moderationRouter.get('/appeals/:id', AppealGet);
moderationRouter.post('/appeals/:id/decision', AppealDecide);

export default moderationRouter;
