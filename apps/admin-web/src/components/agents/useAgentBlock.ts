'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { ActionResult } from '@/lib/api/errors';
import type { AgentBlockKind } from '@/lib/api/agents';
import { useLanguage } from '@/i18n/I18nProvider';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { reportError } from '@/lib/errors/reporter';
import { logger } from '@/lib/logger-client';

export type SetAgentBlock = (input: { kind: AgentBlockKind; value: string; blocked: boolean; reason?: string | null; undo?: boolean }) => Promise<ActionResult<unknown>>;

class BlockFailure extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(`Agent block change failed: ${status}`);
  }
}

/**
 * Blocks or unblocks an app or a domain at once, with Undo (the block list is an emergency switch:
 * no confirmation step). Returns whether it worked; the error to show is in `error`.
 */
export function useAgentBlock(setBlock: SetAgentBlock) {
  const router = useRouter();
  const { t } = useLanguage();
  const { run } = useUndoableAction();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const send = async (kind: AgentBlockKind, value: string, blocked: boolean, reason: string | null, undo = false) => {
    const result = await setBlock({ kind, value, blocked, reason, ...(undo ? { undo: true } : {}) });
    if (!result.ok) throw new BlockFailure(result.status, result.code);
    router.refresh();
  };

  async function change(kind: AgentBlockKind, value: string, blocked: boolean, reason: string | null = null): Promise<boolean> {
    const id = `${kind}:${value}`;
    setBusy(id);
    setError(null);
    try {
      await run({
        action: () => send(kind, value, blocked, reason),
        undo: () => send(kind, value, !blocked, null, true),
        message: t(blocked ? (kind === 'client' ? 'agents.blockedApp' : 'agents.blockedDomain') : kind === 'client' ? 'agents.unblockedApp' : 'agents.unblockedDomain', { target: value }),
        undoneMessage: t('agents.blockUndone'),
      });
      return true;
    } catch (err) {
      const status = err instanceof BlockFailure ? err.status : 0;
      logger.warn('[agents] Block change failed', { kind, status });
      if (status === 0 || status >= 500) reportError(err instanceof Error ? err : new Error(String(err)), { kind: 'fetch', status, shown: true });
      setError(t(status === 400 ? (kind === 'client' ? 'agents.errorClientId' : 'agents.errorDomain') : status === 403 ? 'agents.errorForbidden' : 'agents.errorSave'));
      return false;
    } finally {
      setBusy(null);
    }
  }

  return { change, busy, error };
}
