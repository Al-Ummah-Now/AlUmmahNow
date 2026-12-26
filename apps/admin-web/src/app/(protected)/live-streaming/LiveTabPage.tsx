import { getAdminSession } from '@/lib/auth';
import { canManageLive } from '@/lib/roles';
import { requireTab } from '@/lib/area-access';
import { LiveStreamingView, type LiveTab } from '@/components/live/LiveStreamingView';
import { getLiveAudit, getLiveComparison, getLiveSessions, getLiveSessionsPage, getLiveSettings } from '@/lib/api/live';
import { tablePageSize } from '@/lib/list/page-size-server';
import { defaultRange, isDay } from '@/lib/live-streaming';
import { logger } from '@/lib/logger';

type SearchParams = Record<string, string | string[] | undefined>;

async function read<T>(part: string, load: () => Promise<T>): Promise<T | null> {
  try {
    return await load();
  } catch (error) {
    logger.error('[live-streaming] Failed to load', { part, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** One tab of Live streaming: reads only what it shows, and says so when a part could not be read. */
export async function LiveTabPage({ tab, params = {} }: { tab: LiveTab; params?: SearchParams }) {
  if (!(await requireTab('/live-streaming', tab))) return null;
  const session = await getAdminSession();
  const range = defaultRange();
  const from = isDay(params.from) ? params.from : range.from;
  const to = isDay(params.to) ? params.to : range.to;
  const tests = params.tests === '1';
  const sessions = tab === 'sessions';
  const needsSettings = tab !== 'comparison' && tab !== 'history';
  const recentSize = sessions ? await tablePageSize('live.recent', params) : undefined;
  const offset = Math.max(0, Math.trunc(Number(params.offset)) || 0);
  const [view, active, recentPage, comparison, audit] = await Promise.all([
    needsSettings ? read('settings', getLiveSettings) : null,
    sessions ? read('active sessions', () => getLiveSessions('active', 100)) : [],
    sessions && recentSize ? read('recent sessions', () => getLiveSessionsPage('recent', recentSize, offset)) : null,
    tab === 'comparison' ? read('comparison', () => getLiveComparison(from, to, tests)) : null,
    tab === 'history' ? read('audit', getLiveAudit) : [],
  ]);
  return (
    <LiveStreamingView
      tab={tab}
      initial={{
        view,
        active: active ?? [],
        recent: recentPage?.items ?? [],
        ...(recentSize ? { recentPage: { offset, pageSize: recentSize, more: recentPage?.more ?? false } } : {}),
        comparison,
        audit: audit ?? [],
      }}
      loadFailed={!active || (sessions && !recentPage) || !audit || (tab === 'comparison' && !comparison)}
      range={{ from, to, tests }}
      canManage={canManageLive(session?.user.role)}
    />
  );
}
