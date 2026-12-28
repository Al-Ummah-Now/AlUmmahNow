/**
 * GET /api/collaborations/:id/analytics (AUN-958, R22): the numbers of the one video a channel is credited on.
 * Who: collaborationAnalyticsItem (lib/collaborations.ts). Totals only: no dislikes, no linking sites, no
 * campaign names, nothing about the video's channel or its money.
 */
import { z } from 'zod';
import { AppContext, AuthenticatedRoute } from '../../base';
import { MIN_AUDIENCE_GROUP, buildRetentionCurve, loadRetention, parseRange, type AnalyticsVideo } from '../../lib/analytics';
import { videoAnalyticsInRange } from '../../lib/analytics/video-range';
import { apiError } from '../../lib/api-error';
import { requestChannels } from '../../lib/channelAccess';
import { collaborationAnalyticsItem } from '../../lib/collaborations';
import { CollaborationError, type CollaborationsEnv } from '../../lib/collaborationRows';
import { ResponseError } from '../../lib/types';
import { RecordId } from '../../validation/identifiers';
import { NO_STORE } from '../channel/channelMembers';

const refusal = (description: string) => ({ description, content: { 'application/json': { schema: ResponseError } } });
const counts = (what: string) => z.record(z.string(), z.number()).describe(`Views per ${what}. Groups under ${MIN_AUDIENCE_GROUP} views in the range are counted together as other`);

const Shared = z.object({
	videoId: z.string(),
	title: z.string(),
	titleLocalized: z.record(z.string(), z.string()).optional(),
	duration: z.number().optional().describe('Seconds'),
	dateCreated: z.string(),
	views: z.number().describe('Lifetime, as likes and comments'),
	likes: z.number(),
	comments: z.number(),
	watchTime: z.number().describe('Seconds watched in the range'),
	avgViewDuration: z.number().describe('Seconds'),
	rangeViews: z.number(),
	rangeLikes: z.number(),
	rangeComments: z.number(),
	recentMetrics: z.array(z.object({ date: z.string(), views: z.number(), likes: z.number(), comments: z.number(), watchTime: z.number() })).describe('One entry per day of the range'),
	traffic: z.object({
		totalViews: z.number(),
		sources: z.record(z.string(), z.number()),
		surfaces: counts('client (web, ios, android, embed, …)'),
		devices: counts('device class'),
		countries: counts('country (ISO code)'),
		languages: counts('interface language'),
	}),
	retention: z.object({ starts: z.number(), points: z.array(z.object({ bucket: z.number(), share: z.number() })).nullable() }).describe('The share still watching at each 5% of the video; no points below the minimum number of starts'),
	totalsUpdatedAt: z.string().nullable().describe('When the hourly rebuild last refreshed views and watch time'),
});

export class CollaborationAnalytics extends AuthenticatedRoute {
	schema = {
		tags: ['Collaborations'],
		summary: 'Analytics of a video a channel is credited on',
		description: '🔒 The credited channel’s owner and admins, while it is credited and the video’s channel shares them. Totals of this video only.',
		request: {
			params: z.object({ id: RecordId }),
			query: z.object({
				dateFrom: z.string().max(40).optional().describe('ISO start date (default: 28 days ago)'),
				dateTo: z.string().max(40).optional().describe('ISO end date (default: now)'),
				tz: z.string().max(64).optional().describe('The viewer’s IANA time zone: the default end date, and the days likes and comments fall on, follow it'),
			}),
		},
		responses: {
			'200': { description: 'The numbers', content: { 'application/json': { schema: z.object({ success: z.boolean(), data: Shared }) } } },
			'403': refusal('forbidden: the caller’s role does not allow it, or the video’s channel does not share them'),
			'404': refusal('not_found: no role on the credited channel, it is not credited now, the video can’t be shown, or it is a recording'),
		},
	};
	async handle(c: AppContext) {
		const { params, query } = await this.getValidatedData<typeof this.schema>();
		try {
			const item = await collaborationAnalyticsItem(c.env as unknown as CollaborationsEnv, requestChannels(c as never), params.id, this.getUserId(c));
			const video = item.record as unknown as AnalyticsVideo;
			const range = parseRange(query.dateFrom, query.dateTo, undefined, query.tz);
			const [stats, retentionDays] = await Promise.all([videoAnalyticsInRange(c.env, video, range), loadRetention(c.env, item.id, range)]);
			const { totalViews, sources, surfaces, devices, countries, languages } = stats.traffic;
			const duration = Number(item.record.duration);
			const data: z.infer<typeof Shared> = {
				videoId: item.id,
				title: stats.title,
				...(stats.titleLocalized ? { titleLocalized: stats.titleLocalized } : {}),
				...(duration > 0 ? { duration } : {}),
				dateCreated: stats.dateCreated,
				views: stats.views,
				likes: stats.likes,
				comments: stats.comments,
				watchTime: stats.watchTime,
				avgViewDuration: stats.avgViewDuration,
				rangeViews: stats.rangeViews,
				rangeLikes: stats.rangeLikes,
				rangeComments: stats.rangeComments,
				recentMetrics: stats.recentMetrics.map(({ date, views, likes, comments, watchTime }) => ({ date, views, likes, comments, watchTime })),
				traffic: { totalViews, sources, surfaces, devices, countries, languages },
				retention: buildRetentionCurve(retentionDays, range),
				totalsUpdatedAt: stats.totalsUpdatedAt,
			};
			return c.json({ success: true, data }, 200, NO_STORE);
		} catch (error) {
			if (error instanceof CollaborationError) return apiError(c, error.status, error.code, undefined, NO_STORE);
			throw error;
		}
	}
}
