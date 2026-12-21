'use client';

import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { AgentCallerAccess, CreatorAgentOverride } from '@al-ummah/shared-types';
import type { ActionResult } from '@/lib/api/errors';
import type { AgentOverrideValue } from '@/lib/api/agents';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber, type MessageKey } from '@/i18n/translate';
import { fieldClass } from '@/components/ui';
import { Chip, smallButtonClass } from '@/components/content/parts';
import { confirmButtonClass } from '@/components/creators/TierChangeDialog';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { UserName } from '@/components/audit/UserName';
import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { reportError } from '@/lib/errors/reporter';
import { EditorDialog, PageSave } from '@/components/settings';
import { logger } from '@/lib/logger-client';

export interface AgentAccessControlsProps {
  userId: string;
  override: CreatorAgentOverride | null;
  access: AgentCallerAccess;
  canManage: boolean;
  save: (userId: string, override: AgentOverrideValue, reason: string | null, undo?: boolean) => Promise<ActionResult<unknown>>;
}

const VIA: Record<AgentCallerAccess['via'], MessageKey> = {
  tier: 'agents.viaTier',
  override_allow: 'agents.viaAllow',
  override_deny: 'agents.viaDeny',
  super_admin: 'agents.viaSuperAdmin',
  none: 'agents.viaNone',
};

const CHOICES: ReadonlyArray<{ value: AgentOverrideValue; label: MessageKey; help: MessageKey }> = [
  { value: null, label: 'agents.followTier', help: 'agents.followTierHelp' },
  { value: 'allow', label: 'agents.alwaysAllow', help: 'agents.alwaysAllowHelp' },
  { value: 'deny', label: 'agents.neverAllow', help: 'agents.neverAllowHelp' },
];

class SaveFailure extends Error {
  constructor(readonly status: number) {
    super(`Agent access override failed: ${status}`);
  }
}

/** What agent access this person has now, and the admin's override (Follow the tier / Allow / Deny). */
export function AgentAccessControls({ userId, override, access, canManage, save }: AgentAccessControlsProps) {
  const router = useRouter();
  const { t, locale } = useLanguage();
  const { run } = useUndoableAction();
  const ids = useId();
  const n = (value: number) => formatNumber(value, locale);
  const stored: AgentOverrideValue = override?.override ?? null;
  const [choice, setChoice] = useState<AgentOverrideValue>(stored);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed = choice !== stored;

  const send = async (value: AgentOverrideValue, why: string | null, undo = false) => {
    const result = await save(userId, value, why, undo);
    if (!result.ok) throw new SaveFailure(result.status);
    router.refresh();
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!changed) return;
    setBusy(true);
    setError(null);
    const before = stored;
    const beforeReason = override?.reason ?? null;
    try {
      await run({
        action: () => send(choice, reason.trim() || null),
        undo: () => send(before, beforeReason, true),
        message: t(choice === null ? 'agents.savedFollow' : choice === 'allow' ? 'agents.savedAllow' : 'agents.savedDeny'),
        undoneMessage: t('agents.savedUndone'),
      });
      setReason('');
      setOpen(false);
    } catch (err) {
      const status = err instanceof SaveFailure ? err.status : 0;
      logger.warn('[agents] Override save failed', { userId, status });
      if (status === 0 || status >= 500) reportError(err instanceof Error ? err : new Error(String(err)), { kind: 'fetch', status, shown: true });
      setError(t(status === 403 ? 'agents.errorForbidden' : 'agents.errorSave'));
      setChoice(stored);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1 text-sm" data-testid="agent-access-state">
        <p className="text-fg">
          <Chip help="users.agent-allowed" tone={access.allowed ? 'good' : 'neutral'}>{t(access.allowed ? 'agents.allowed' : 'agents.notAllowed')}</Chip> {t(VIA[access.via])}
        </p>
        {access.allowed && (
          <p className="text-fg-muted" data-testid="agent-access-limits">
            {t('agents.limitsLine', { perMinute: n(access.requestsPerMinute), perDay: n(access.writesPerDay) })}
          </p>
        )}
        {override && (
          <p className="text-xs text-fg-muted" data-testid="agent-access-override-by">
            {fillNodes(t(override.reason ? 'agents.overrideByReason' : 'agents.overrideBy', { reason: override.reason ?? '' }), {
              who: <UserName id={override.updatedBy} />,
              date: <LocalTime value={override.updatedAt} />,
            })}
          </p>
        )}
      </div>
      {canManage && (
        <button
          type="button"
          className={`${smallButtonClass} self-start`}
          aria-haspopup="dialog"
          onClick={() => {
            setChoice(stored);
            setReason('');
            setError(null);
            setOpen(true);
          }}
          data-testid="agent-access-open"
        >
          {t('common.edit')}
        </button>
      )}
      {open && (
        <EditorDialog title={t('agents.overrideTitle')} testId="agent-access" onClose={() => setOpen(false)}>
        <form onSubmit={submit} noValidate className="flex flex-col gap-3" aria-labelledby={`${ids}-title`} data-testid="agent-access-form">
          <fieldset className="flex flex-col gap-2">
            <legend id={`${ids}-title`} className="sr-only">{t('agents.overrideTitle')}</legend>
            {CHOICES.map((c) => {
              const key = c.value ?? 'tier';
              return (
                <div key={key} className="flex flex-col gap-0.5">
                  <label className="flex items-center gap-2 text-sm text-fg">
                    <input
                      type="radio"
                      name={`${ids}-override`}
                      checked={choice === c.value}
                      disabled={busy}
                      aria-describedby={`${ids}-${key}-help`}
                      onChange={() => setChoice(c.value)}
                      className="h-4 w-4 accent-accent"
                      data-testid={`agent-access-${key}`}
                    />
                    {t(c.label)}
                  </label>
                  <span id={`${ids}-${key}-help`} className="ps-6 text-xs text-fg-muted">{t(c.help)}</span>
                </div>
              );
            })}
          </fieldset>
          {changed && (
            <label className="flex flex-col gap-1 text-sm text-fg-muted">
              <span className="text-fg font-medium">{t('agents.reason')}</span>
              <input
                type="text"
                value={reason}
                maxLength={500}
                disabled={busy}
                onChange={(e) => setReason(e.target.value)}
                className={fieldClass}
                data-testid="agent-access-reason"
              />
              <span className="text-xs">{t('agents.reasonHelp')}</span>
            </label>
          )}
          <PageSave>
            {error && (
              <p role="alert" className="text-sm text-danger-fg" data-testid="agent-access-error">{error}</p>
            )}
            <button type="submit" disabled={!changed || busy} className={confirmButtonClass} data-testid="agent-access-save">
              {busy ? t('agents.saving') : t('agents.save')}
            </button>
          </PageSave>
        </form>
        </EditorDialog>
      )}
    </div>
  );
}
