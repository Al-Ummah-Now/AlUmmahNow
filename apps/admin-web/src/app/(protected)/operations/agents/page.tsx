import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { getContentPermissions } from '@/lib/api/content';
import type { AdminContentPermission } from '@/lib/api/content-types';
import { getAgentUsage, listAgentBlocks, listAgentPulls, setAgentBlock, type AgentBlock, type AgentClientUsage, type PullJobRow, type PullStatus } from '@/lib/api/agents';
import { PageHeader } from '@/components/content/parts';
import { pickParams, type SearchParams } from '@/components/content/query';
import { AgentBlocksView } from '@/components/agents/AgentBlocksView';
import { AgentUsageTable } from '@/components/agents/AgentUsageTable';
import { AgentPullsTable } from '@/components/agents/AgentPullsTable';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

const PULL_STATUSES = ['queued', 'pulling', 'done', 'failed'] as const;

/**
 * Operations › Agents (wiki AUN-AGENTS §8.3, AGT-D3): the block list that stops an AI app (its
 * client id) or every app on a domain from signing in or calling the videos API (the agent kill
 * switch), which apps made requests in the last days, and the URL pulls they started (the
 * `video_pull` queue: what is copying, what failed and why; never the link itself).
 * Every admin reads; blocking needs creators:manage (admin-api checks and audits it).
 */
export default async function AgentsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  if (!(await requireTab('/operations', 'agents'))) return null;
  const { t, locale } = await getI18n();
  const params = pickParams(await searchParams, { pulls: [...PULL_STATUSES, 'all'] });
  // Newest pulls of every status unless one is picked
  const pullStatus = params.pulls && params.pulls !== 'all' ? (params.pulls as PullStatus) : undefined;
  const log = (what: string) => (error: unknown) => {
    logger.error(`[agents] Failed to load ${what}`, { error: error instanceof Error ? error.message : String(error) });
    return null;
  };
  const [blocks, usage, pulls, permissions] = await Promise.all([
    listAgentBlocks().then((r) => r.blocks).catch(log('the block list')) as Promise<AgentBlock[] | null>,
    getAgentUsage(7).catch(log('usage')) as Promise<{ days: number; clients: AgentClientUsage[] } | null>,
    listAgentPulls(pullStatus ? { status: pullStatus } : {}).then((r) => r.items).catch(log('pulls')) as Promise<PullJobRow[] | null>,
    getContentPermissions().catch((): AdminContentPermission[] => []),
  ]);
  const canManage = permissions.includes('creators:manage');
  return (
    <div className="flex flex-col gap-8">
      <PageHeader locale={locale} title={t('agents.title')} subtitle={t('agents.subtitle')} t={t} inArea />
      <AgentBlocksView blocks={blocks} canManage={canManage} setBlock={setAgentBlock} />
      <AgentUsageTable usage={usage} blockedClients={(blocks ?? []).filter((b) => b.kind === 'client').map((b) => b.target)} canManage={canManage} setBlock={setAgentBlock} />
      <AgentPullsTable pulls={pulls} status={pullStatus ?? null} />
    </div>
  );
}
