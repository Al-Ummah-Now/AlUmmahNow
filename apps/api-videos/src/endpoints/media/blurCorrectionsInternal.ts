/**
 * Internal (X-API-Key): corrections of the check for women, for admin-api, which checks the role and keeps the audit log
 * (lib/media/blur-corrections.ts). Who acts is `actorId`.
 *
 *   GET  /internal/blur-corrections                ?status=open | decided & cursor= & limit=
 *   GET  /internal/blur-corrections/overview       how many are in each view, and the month
 *   GET  /internal/blur-corrections/files          ?list=failed | waiting | blurred & limit= & cursor= (lib/media/blur-lists.ts)
 *   POST /internal/blur-corrections/list, /overview, /files: the same three without what is in { without }, which is closed to who asks
 *   GET  /internal/blur-corrections/about          ?id= or ?kind= & subject=: the file, and what reviews can name it by
 *   POST /internal/blur-corrections/again          { kind, subject }: a check that was given up
 *   POST /internal/blur-corrections                { kind, subject }: the case of any picture or video
 *   GET  /internal/blur-corrections/:id            with `preview`, of a video: what plays for everybody
 *   POST /internal/blur-corrections/:id/look       the clear picture or video, for a short time; written down first
 *   POST /internal/blur-corrections/:id/decision   { decision, version, people? }: of a video, who is shown or blurred, and the places that are marked
 *   POST /internal/blur-corrections/:id/undo       { version }, for ten minutes
 *   POST /internal/blur-corrections/notices/retry  { id }: "Send again" on the Errors page, for a notice to the owner that could not be sent
 */
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { apiError } from '../../lib/api-error';
import { caseFor, CorrectionError, decideCorrection, listCorrections, MARK_MS, MARKS, PAGE, readCorrection, recordLook, reviewedAs, retryNotice, undoDecision, type CorrectionsEnv, type People } from '../../lib/media/blur-corrections';
import { blurOverview, listFiles, LISTS, namesOf, previewOf, tryAgain, type ListsEnv } from '../../lib/media/blur-lists';
import { applyPlayback, choosePlayback } from '../../lib/media/playback';
import { clearUrl } from '../../lib/media/picture-blur';
import { publicUrl } from '../../lib/media/picture-check';

const actorId = z.string().min(1).max(100);
const version = z.number().int().positive();
const part = z.number().min(0).max(1);
const Status = z.enum(['open', 'decided']);
const Cursor = z.string().regex(/^-?\d{1,16}~[\w-]{1,64}$/).optional();
const List = z.enum(LISTS);
const Limit = z.coerce.number().int().min(1).max(100).default(PAGE);
const Place = z.string().regex(/^\d{1,6}~\d{1,16}~[\w-]{1,80}$/).optional();
const Open = z.object({ actorId, kind: z.enum(['picture', 'video']), subject: z.string().min(1).max(500) });
const Without = z.object({ without: z.array(z.string().max(600)) });
const About = z.union([z.object({ id: z.string().min(1).max(64) }), Open.omit({ actorId: true })]);
const Look = z.object({ actorId });
const Undo = z.object({ actorId, version });
const Retry = z.object({ id: z.string().min(1).max(64) });
/** A box as left, top, right, bottom, from 0 to 1 */
const Mark = z.object({ fromMs: z.number().int().min(0).max(1e9), toMs: z.number().int().max(1e9), box: z.tuple([part, part, part, part]) })
	.refine(({ fromMs, toMs, box: [x0, y0, x1, y1] }) => toMs - fromMs >= MARK_MS[0] && toMs - fromMs <= MARK_MS[1] && x1 > x0 && y1 > y0);
const Decide = Undo.extend({
	decision: z.enum(['keep', 'show', 'blur', 'people']),
	people: z.object({
		people: z.array(z.object({ n: z.number().int().min(1).max(1e6), show: z.boolean() })).max(200),
		marks: z.array(Mark).max(MARKS),
	}).optional(),
}).refine((d) => (d.decision === 'people') === !!d.people);

type Env = { Bindings: ListsEnv };
const STATUS = { not_found: 404, off: 404, own: 403, not_owner: 403, too_many: 429 } as const;
const CODE = { not_found: 'not_found', off: 'feature_off', own: 'forbidden', not_owner: 'forbidden', too_many: 'rate_limited' } as const;

async function bodyOf<T extends z.ZodTypeAny>(c: Context<Env>, schema: T): Promise<z.infer<T> | null> {
	const parsed = schema.safeParse(await c.req.json().catch(() => null));
	return parsed.success ? parsed.data : null;
}

export function createBlurCorrectionsInternalRouter() {
	const app = new Hono<Env>();
	app.onError((error, c) => {
		if (!(error instanceof CorrectionError)) throw error;
		const key = error.code as keyof typeof STATUS;
		return apiError(c, STATUS[key] ?? 409, CODE[key] ?? 'conflict', { reason: error.code });
	});
	app.use('*', async (c, next) => {
		await next();
		c.header('cache-control', 'no-store');
	});
	/** A GET leaves nothing out. Null: a POST that does not say what to */
	const withoutOf = async (c: Context<Env>) => (c.req.method === 'GET' ? [] : ((await bodyOf(c, Without))?.without ?? null));
	const cases = async (c: Context<Env>) => {
		const without = await withoutOf(c);
		const status = Status.safeParse(c.req.query('status') ?? 'open');
		const cursor = Cursor.safeParse(c.req.query('cursor'));
		const limit = Limit.safeParse(c.req.query('limit'));
		if (!status.success || !cursor.success || !limit.success || !without) return apiError(c, 400, 'invalid_request');
		const [at, id] = cursor.data?.split('~') ?? [];
		const { items, next, withheld } = await listCorrections(c.env, status.data, id ? { at: Number(at), id } : undefined, limit.data, without);
		const nameOf = await namesOf(c.env, items);
		return c.json({ success: true, result: { items: items.map((item) => ({ ...item, ...nameOf(item) })), cursor: next ? `${next.at}~${next.id}` : null, withheld } });
	};
	app.get('/', cases);
	app.post('/list', cases);
	app.post('/', async (c) => {
		const body = await bodyOf(c, Open);
		return body ? c.json({ success: true, result: { id: await caseFor(c.env, body.kind, body.subject) } }) : apiError(c, 400, 'invalid_request');
	});
	app.get('/about', async (c) => {
		const of = About.safeParse(c.req.query());
		return of.success ? c.json({ success: true, result: await reviewedAs(c.env, of.data) }) : apiError(c, 400, 'invalid_request');
	});
	app.on(['GET', 'POST'], '/overview', async (c) => {
		const without = await withoutOf(c);
		return without ? c.json({ success: true, result: await blurOverview(c.env, undefined, without) }) : apiError(c, 400, 'invalid_request');
	});
	app.on(['GET', 'POST'], '/files', async (c) => {
		const without = await withoutOf(c);
		const list = List.safeParse(c.req.query('list'));
		const limit = Limit.safeParse(c.req.query('limit'));
		const cursor = Place.safeParse(c.req.query('cursor'));
		if (!list.success || !limit.success || !cursor.success || !without) return apiError(c, 400, 'invalid_request');
		const [rank, at, tie] = cursor.data?.split('~') ?? [];
		const { next, ...page } = await listFiles(c.env, list.data, { limit: limit.data, without, after: tie ? { rank: Number(rank), at: Number(at), tie } : undefined });
		return c.json({ success: true, result: { ...page, cursor: next ? `${next.rank}~${next.at}~${next.tie}` : null } });
	});
	app.post('/again', async (c) => {
		const body = await bodyOf(c, Open);
		return body ? c.json({ success: true, result: { now: await tryAgain(c.env, body.kind, body.subject) } }) : apiError(c, 400, 'invalid_request');
	});
	app.post('/notices/retry', async (c) => {
		const body = await bodyOf(c, Retry);
		if (!body) return apiError(c, 400, 'invalid_request');
		const result = await retryNotice(c.env, body.id);
		if (result === 'waits') return apiError(c, 409, 'conflict', { reason: 'waits' });
		return result === 'done' ? c.json({ success: true, result: { sent: true } }) : apiError(c, 503, 'service_unavailable');
	});
	app.get('/:id', async (c) => {
		const one = await readCorrection(c.env, c.req.param('id'));
		const [nameOf, preview] = await Promise.all([namesOf(c.env, [one]), one.kind === 'video' ? previewOf(c.env, one.subject) : null]);
		return c.json({ success: true, result: { ...one, ...nameOf(one), ...(one.kind === 'video' ? { preview } : {}) } });
	});
	app.post('/:id/look', async (c) => {
		const body = await bodyOf(c, Look);
		if (!body) return apiError(c, 400, 'invalid_request');
		const { picture, video } = await recordLook(c.env, c.req.param('id'), body.actorId);
		if (picture) return c.json({ success: true, result: { url: picture.clear === 'private' ? await clearUrl(c.env, picture) : publicUrl(c.env, picture.path) } });
		const choice = await choosePlayback(c.env as never, video as never, { context: 'clear', clear: true });
		const { playUrl, sources } = applyPlayback<{ playUrl?: string; sources?: unknown[] }>({}, choice, video as never);
		return c.json({ success: true, result: { playUrl: playUrl ?? null, sources: sources ?? [] } });
	});
	app.post('/:id/decision', async (c) => {
		const body = await bodyOf(c, Decide);
		return body ? c.json({ success: true, result: await decideCorrection(c.env, { ...body, people: body.people as People | undefined, id: c.req.param('id') }) }) : apiError(c, 400, 'invalid_request');
	});
	app.post('/:id/undo', async (c) => {
		const body = await bodyOf(c, Undo);
		return body ? c.json({ success: true, result: await undoDecision(c.env, { ...body, id: c.req.param('id') }) }) : apiError(c, 400, 'invalid_request');
	});
	return app;
}
