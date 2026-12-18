/**
 * Agent usage for the videos admin (Operations -> Agents, wiki AUN-AGENTS §8.3): requests per app
 * over the last days, from the per-app daily counts the gate keeps (gate.ts, `c:<day>:<client>`).
 * A range read on the bucket index, never a table scan.
 */
import { CLIENT_USAGE_DAYS, clientBucketRange } from './gate';

export interface AgentClientUsage {
	clientId: string;
	requests: number;
	/** People who used the app in the period */
	users: number;
	/** The last day it was used (YYYY-MM-DD, UTC) */
	lastDay: string;
}

const DAY = 86_400_000;

export async function agentUsageByClient(db: D1Database, days: number, now = Date.now()): Promise<{ days: number; clients: AgentClientUsage[] }> {
	const span = Math.min(CLIENT_USAGE_DAYS, Math.max(1, Math.floor(days) || 1));
	const today = Math.floor(now / DAY);
	const range = clientBucketRange(today - span + 1, today);
	const { results } = await db
		.prepare(
			`SELECT substr(bucket, 10) AS client_id, SUM(count) AS requests, COUNT(DISTINCT user_id) AS users, MAX(substr(bucket, 3, 6)) AS last_day
			 FROM agent_usage WHERE bucket >= ?1 AND bucket < ?2
			 GROUP BY client_id ORDER BY requests DESC LIMIT 200`,
		)
		.bind(range.from, range.to)
		.all<{ client_id: string; requests: number; users: number; last_day: string }>();
	return {
		days: span,
		clients: (results ?? []).map((row) => ({
			clientId: row.client_id,
			requests: Number(row.requests) || 0,
			users: Number(row.users) || 0,
			lastDay: new Date(Number(row.last_day) * DAY).toISOString().slice(0, 10),
		})),
	};
}
