'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_MAX_COLLABORATORS, type CollaborationItemKind } from '@al-ummah/shared-types';
import { CollaborationError, getItemCollaborators, saveItemCollaborators, type VideoCollaborators } from '@/lib/collaborations/api';
import { rowState, sameRows, saveList, toCreditChannel, withRefused, type CollaboratorRow } from '@/lib/collaborations/field';
import { logger } from '@/lib/logger-client';

function toRows(answer: VideoCollaborators, lang: string): CollaboratorRow[] {
  return answer.collaborators.flatMap(({ channel, state, analytics, link }) => {
    const shown = rowState(state);
    return shown ? [{ channel: toCreditChannel(channel, lang), state: shown, analytics, link }] : [];
  });
}

/** `first`: the list read with the page, so its rows are there from the start. A video's (or a recording's) collaborators for its edit page: loaded once, changed in the form, saved with the page's Save. */
export function useCollaborators({ itemId, kind = 'video', channelId, enabled, lang, first }: { itemId: string; kind?: CollaborationItemKind; channelId: string; enabled: boolean; lang: string; first?: VideoCollaborators }) {
  const [rows, setRows] = useState<CollaboratorRow[]>(() => (first ? toRows(first, lang) : []));
  const [saved, setSaved] = useState<CollaboratorRow[]>(rows);
  const [max, setMax] = useState(first?.limit ?? (DEFAULT_MAX_COLLABORATORS as number));
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>(first ? 'ready' : 'loading');
  const revision = useRef(first?.revision ?? '');
  const known = useRef(!!first);
  const item = useMemo(() => ({ id: itemId, kind }), [itemId, kind]);

  /** Shows the list as the API has it, and returns its rows. */
  const take = useCallback((answer: VideoCollaborators) => {
    const next = toRows(answer, lang);
    revision.current = answer.revision;
    setMax(answer.limit);
    setRows(next);
    setSaved(next);
    return next;
  }, [lang]);

  const load = useCallback(async () => {
    setStatus('loading');
    try {
      take(await getItemCollaborators(channelId, item));
      setStatus('ready');
    } catch (error) {
      logger.warn('[collaborations] The collaborators were not loaded', { item, error });
      setStatus('failed');
    }
  }, [channelId, item, take]);
  useEffect(() => {
    if (!enabled) return;
    if (known.current) known.current = false;
    else void load();
  }, [enabled, load]);

  /** False when a channel could not be invited; throws when nothing was saved. */
  const save = useCallback(async () => {
    try {
      const answer = await saveItemCollaborators(channelId, item, { revision: revision.current, collaborators: saveList(rows) });
      const refused = new Set((answer.refused ?? []).map((one) => one.channelId));
      const next = take(answer);
      if (refused.size) setRows(withRefused(next, rows, refused));
      return refused.size === 0;
    } catch (error) {
      // Someone else saved meanwhile: their list comes with the refusal, to be looked at before saving again
      if (error instanceof CollaborationError && error.code === 'changed_elsewhere' && error.data) take(error.data as VideoCollaborators);
      throw error;
    }
  }, [channelId, item, rows, take]);

  return { rows, setRows, max, status, retry: load, save, dirty: enabled && status === 'ready' && !sameRows(rows, saved) };
}
