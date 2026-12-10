import type { AgentCallerAccess, CreatorAgentOverride } from '@al-ummah/shared-types';
import { getUserAgentAccess, setUserAgentAccess } from '@/lib/api/agents';
import { getI18n } from '@/i18n/server';
import { ErrorAlert, cardClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { AgentAccessControls } from './AgentAccessControls';
import { RelatedSettings, SETTING_SECTION_CLASS } from '@/components/settings';
import { SETTINGS_REGISTRY } from '@/lib/settings-relations';

import { HelpCard } from '@/components/help/HelpCard';
/**
 * The user page's agent access (wiki AUN-AGENTS §6.4): whether this person may connect AI
 * assistants and use the `aun` CLI, why (their tier, an admin's override, super admin), their
 * limits, and the override (creators:manage, audited, with Undo). Videos-side data.
 */
export async function UserAgentAccessPanel({ userId, canManage }: { userId: string; canManage: boolean }) {
  const { t } = await getI18n();
  let data: { override: CreatorAgentOverride | null; access: AgentCallerAccess } | null = null;
  try {
    data = await getUserAgentAccess(userId);
  } catch (e) {
    logger.error('[agents] Failed to load agent access', { userId, error: e instanceof Error ? e.message : String(e) });
  }
  return (
    <HelpCard help="users.agent-access" id="agent-access" className={`${cardClass} ${SETTING_SECTION_CLASS} mb-6`} aria-labelledby="agent-access-title" data-testid="user-agent-access">
      <h2 id="agent-access-title" className="text-lg font-semibold text-fg mb-1">{t('agents.userTitle')}</h2>
      <p className="text-sm text-fg-muted mb-4">{t('agents.userHint')}</p>
      {!data ? (
        <ErrorAlert testId="user-agent-access-failed">{t('agents.userLoadFailed')}</ErrorAlert>
      ) : (
        <AgentAccessControls userId={userId} override={data.override} access={data.access} canManage={canManage} save={setUserAgentAccess} />
      )}
      <RelatedSettings
        items={[
          { target: SETTINGS_REGISTRY['features-agent-access'], kind: 'depends_on' },
          { target: SETTINGS_REGISTRY['operations-agents'], kind: 'depends_on' },
          { target: SETTINGS_REGISTRY['tiers-limits'], kind: 'shared_limit' },
        ]}
      />
    </HelpCard>
  );
}
