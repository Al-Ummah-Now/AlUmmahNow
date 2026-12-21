import type { ReactNode } from 'react';
import { getStatusOverview, getStatusSubscriptions } from '@/lib/api/status';
import type { StatusOverview, StatusSubscriptions } from '@/lib/api/status-types';
import { AdminApiError } from '@/lib/api/errors';
import { getI18n } from '@/i18n/server';
import { ErrorAlert } from '@/components/ui';
import { logger } from '@/lib/logger';

/** The status Worker's overview, or the error to show in its place. */
export async function loadOverview(): Promise<{ overview: StatusOverview; failed?: undefined } | { overview?: undefined; failed: ReactNode }> {
  try {
    return { overview: await getStatusOverview() };
  } catch (error) {
    logger.error('[status] Failed to load the overview', { error: error instanceof Error ? error.message : String(error) });
    const { t } = await getI18n();
    return { failed: <ErrorAlert testId="status-load-error">{error instanceof AdminApiError && error.status === 503 ? t('statusPage.notConfigured') : t('statusPage.loadFailed')}</ErrorAlert> };
  }
}

/** Email subscriber counts, webhooks and notifications, or the error to show in their place. */
export async function loadSubscriptions(): Promise<{ subs: StatusSubscriptions; failed?: undefined } | { subs?: undefined; failed: ReactNode }> {
  try {
    return { subs: await getStatusSubscriptions() };
  } catch (error) {
    logger.error('[status] Failed to load subscriptions', { error: error instanceof Error ? error.message : String(error) });
    const { t } = await getI18n();
    return { failed: <ErrorAlert testId="status-subs-error">{error instanceof AdminApiError && error.status === 503 ? t('statusPage.notConfigured') : t('statusPage.loadFailed')}</ErrorAlert> };
  }
}
