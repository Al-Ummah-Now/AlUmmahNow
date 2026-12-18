import { cache } from 'react';
import { getCostsDashboard } from '@/lib/api/costs';
import type { CostsDashboard } from '@/lib/api/costs-types';
import { AdminApiError } from '@/lib/api/errors';
import { getAdminSession } from '@/lib/auth';
import { canReadOps } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import type { Translator } from '@/i18n/translate';
import { ErrorAlert } from '@/components/ui';
import { PageTabs } from '@/components/PageTabs';
import { logger } from '@/lib/logger';
import { opsFormats, type OpsFormats } from '../operations/model';
import { BudgetNotice, CostsHeader, TokenNotice } from './sections';
import { CheckCollector } from './CheckCollector';
import { CostJobsSync } from './CostJobs';
import { HelpTips } from '@/components/help/HelpTips';
import { tipsFor } from '@/lib/help/content';
import type { Locale } from '@/i18n/config';

function loadError(error: unknown, t: Translator): string {
  if (error instanceof AdminApiError && error.status === 503) return error.code === 'not_ready' ? t('costs.notReady') : t('costs.notConfigured');
  return t('costs.loadFailed');
}

export interface CostsContext {
  d: CostsDashboard | null;
  /** Why the dashboard did not load ('' when it did) */
  error: string;
  t: Translator;
  f: OpsFormats;
  locale: string;
  now: Date;
  session: Awaited<ReturnType<typeof getAdminSession>>;
}

/**
 * The costs dashboard (admin-api GET /api/costs, ops:read) for one Costs tab, or null with the reason. Null with
 * `noAccess` when the admin may not read costs.
 */
/** One dashboard read per request: the layout (header, banners) and the tab share it */
const dashboard = cache(async () => getCostsDashboard());

export async function loadCosts(): Promise<CostsContext & { noAccess: boolean }> {
  const { t, locale } = await getI18n();
  const session = await getAdminSession();
  const base = { t, locale, f: opsFormats(locale), now: new Date(), session };
  if (!canReadOps(session?.user.role)) return { ...base, d: null, error: '', noAccess: true };
  try {
    return { ...base, d: await dashboard(), error: '', noAccess: false };
  } catch (e) {
    logger.error('[costs] Failed to load the dashboard', { error: e instanceof Error ? e.message : String(e), status: e instanceof AdminApiError ? e.status : undefined });
    return { ...base, d: null, error: loadError(e, t), noAccess: false };
  }
}

/**
 * What every Costs tab shows around its own sections (layout.tsx): the header with the data's age, the tabs, and the
 * banners that matter on every tab (no token, no budget). Why the dashboard did not load is said by each tab that
 * needs it (CostsLoadError), not by Databases, which reads its own endpoint.
 */
export function CostsFrame({ ctx, children }: { ctx: CostsContext; children: React.ReactNode }) {
  const { d, t, f, now, locale } = ctx;
  return (
    // The "?" popovers of the collector's triggers and progress (wiki AUN-ADMIN-HELP, area costs-collection)
    <HelpTips tips={tipsFor(locale as Locale, 'costs-collection')}>
    <div className="space-y-6" data-testid="costs-page">
      <div>
        <CostsHeader d={d} t={t} f={f} now={now} />
        <div className="mt-6 [&>nav]:mb-0">
          <PageTabs area="/costs" label="subPages.costs.label" />
        </div>
      </div>
      {d && (
        <>
          {/* The runs started from this page: seeded here, polled while one is under way */}
          <CostJobsSync jobs={d.jobs ?? []} />
          <TokenNotice d={d} t={t} check={<CheckCollector />} />
          <BudgetNotice d={d} t={t} />
        </>
      )}
      {children}
    </div>
    </HelpTips>
  );
}

/** The dashboard did not load: said once, in place of the tab's sections */
export const CostsLoadError = ({ ctx }: { ctx: CostsContext }) => (ctx.error ? <ErrorAlert testId="costs-load-error">{ctx.error}</ErrorAlert> : null);

export const noCostsAccess = (t: Translator) => <ErrorAlert testId="costs-no-access">{t('costs.noAccess')}</ErrorAlert>;
