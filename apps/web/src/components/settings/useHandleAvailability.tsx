'use client';

/**
 * Live channel @handle check shared by ChannelHeader (inline edit) and
 * Studio's Customisation → Profile (save gate). Runs a client format check before
 * hitting `/api/channels/handle-available`, debounced cleanly.
 */

import React, { useEffect, useState } from 'react';
import { checkHandleAvailability, type HandleProblem } from '@/lib/api/channel-profile';
import { localHandleProblem } from '@/lib/channel-url';
import { useLanguage } from '@/hooks/useLanguage';
import { logger } from '@/lib/logger-client';

export type HandleStatus =
  | { state: 'idle' | 'checking' | 'current' }
  | { state: 'available' }
  | { state: 'unavailable'; reason: HandleProblem };

export function normalizeHandle(raw: string): string {
  return raw.trim().replace(/^@+/, '');
}

export function useHandleAvailability(handle: string, currentHandle: string | undefined, channelId: string): HandleStatus {
  const [status, setStatus] = useState<HandleStatus>({ state: 'idle' });
  const normalized = normalizeHandle(handle);

  useEffect(() => {
    let cancelled = false;
    const report = (next: HandleStatus) => {
      if (!cancelled) setStatus(next);
    };

    if (!normalized || (currentHandle && normalized === currentHandle)) {
      report({ state: currentHandle && normalized === currentHandle ? 'current' : 'idle' });
      return () => {
        cancelled = true;
      };
    }

    const local = localHandleProblem(normalized);
    if (local) {
      report({ state: 'unavailable', reason: local });
      return () => {
        cancelled = true;
      };
    }

    report({ state: 'checking' });
    const timer = setTimeout(async () => {
      try {
        const result = await checkHandleAvailability(normalized, channelId);
        if (!result) {
          report({ state: 'idle' });
          return;
        }
        report(result.available ? { state: 'available' } : { state: 'unavailable', reason: result.reason || 'taken' });
      } catch (error) {
        logger.warn('[useHandleAvailability] Availability check failed', { error, channelId });
        report({ state: 'idle' });
      }
    }, 400);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [normalized, currentHandle, channelId]);

  return status;
}

/** "@{handle} is available" with the handle isolated left-to-right, so the "@" stays on its side in Arabic */
function HandleInText({ text, handle }: { text: string; handle: string }) {
  const [before, after = ''] = text.split('@{handle}');
  if (before === text) return <>{text.replace('{handle}', handle)}</>;
  return (
    <>
      {before}
      <bdi dir="ltr">@{handle}</bdi>
      {after}
    </>
  );
}

export function HandleStatusText({ status, handle }: { status: HandleStatus; handle: string }) {
  const { t } = useLanguage();
  if (status.state === 'idle') return null;

  const problemText: Record<HandleProblem, string> = {
    too_short: t.channel.handleTooShort,
    too_long: t.channel.handleTooLong,
    invalid_characters: t.channel.handleInvalid,
    reserved: t.channel.handleReserved,
    taken: t.channel.handleTaken,
  };

  return (
    <span data-testid="channel-handle-status" data-state={status.state}>
      {status.state === 'checking' && <span className="text-muted-foreground">{t.channel.handleChecking}</span>}
      {status.state === 'available' && (
        <span className="text-[var(--inline-edit-success)]">
          <HandleInText text={t.channel.handleAvailable} handle={normalizeHandle(handle)} />
        </span>
      )}
      {status.state === 'current' && <span className="text-muted-foreground">{t.channel.handleCurrent}</span>}
      {status.state === 'unavailable' && <span className="text-[var(--inline-edit-error)]">{problemText[status.reason]}</span>}
    </span>
  );
}
