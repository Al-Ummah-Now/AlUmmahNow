'use client';

import { useState } from 'react';
import { COLLABORATION_REMOVE_REASON, type AdminCollaboration, type AdminCollaborationChannel, type AdminCollaborationPage, type CollaborationState } from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { fillNodes } from '@/components/audit/fill';
import { LocalTime } from '@/components/LocalTime';
import { ErrorAlert, linkClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import type { ActionResult } from '@/lib/api/errors';
import { ActionFeedback, ConfirmButton, useContentAction } from './actions';
import { Chip, SectionCard, smallButtonClass, type ChipTone } from './parts';

const STATE_TONE: Partial<Record<CollaborationState, ChipTone>> = { accepted: 'good', waiting: 'warn' };

interface Props {
  of: 'videos' | 'channels';
  id: string;
  /** The first page; null when it could not be read */
  page: AdminCollaborationPage | null;
  canManage: boolean;
  more: (of: Props['of'], id: string, cursor: string) => Promise<ActionResult<AdminCollaborationPage>>;
  end: (item: AdminCollaboration['item'], collaborationId: string, reason?: string) => Promise<ActionResult<AdminCollaboration>>;
}

/**
 * The channels named on a video (its admin page), or the collaborations of a channel (AUN-958): who, in
 * which state, since when and by whom. Removing a name asks for a reason both channels read; an
 * invitation still open is cancelled without one.
 */
export function CollaborationsPanel({ of, id, page, canManage, more, end }: Props) {
  const { t, locale } = useLanguage();
  const action = useContentAction();
  const [later, setLater] = useState<AdminCollaborationPage | null>(null);
  // Rows ended here: a row of a later page is not read again by the page's refresh
  const [ended, setEnded] = useState<Record<string, AdminCollaboration>>({});

  const first = page?.items ?? [];
  const shown = new Set(first.map((row) => row.id));
  const rows = [...first, ...(later?.items ?? []).filter((row) => !shown.has(row.id))].map((row) => (ended[row.id]?.since >= row.since ? ended[row.id] : row));
  const cursor = later ? later.cursor : (page?.cursor ?? null);

  const channelName = (channel: AdminCollaborationChannel) => channel.nameLocalized?.[locale] || channel.name || t('collaborations.goneChannel');
  const itemTitle = (item: AdminCollaboration['item']) => item.titleLocalized?.[locale] || item.title || t('collaborations.goneVideo');
  const channelLink = (channel: AdminCollaborationChannel) => (
    <Link href={`/channels/${encodeURIComponent(channel.id)}`} className={`${linkClass} [overflow-wrap:anywhere]`} dir="auto" title={channel.name ? undefined : channel.id}>
      {channelName(channel)}
    </Link>
  );

  async function loadMore() {
    if (!cursor) return;
    const next = await action.run('more', () => more(of, id, cursor), { refresh: false });
    if (next) setLater({ items: [...(later?.items ?? []), ...next.items], cursor: next.cursor });
  }

  async function finish(row: AdminCollaboration, reason?: string) {
    const done = await action.run(row.id, () => end(row.item, row.id, reason), { success: t(reason ? 'collaborations.removed' : 'collaborations.cancelled') });
    if (done) setEnded((all) => ({ ...all, [row.id]: done }));
  }

  function endButton(row: AdminCollaboration) {
    if (!canManage || (row.state !== 'accepted' && row.state !== 'waiting')) return null;
    const names = { channel: channelName(row.channel), video: itemTitle(row.item) };
    const shared = { danger: true, busy: action.busy === row.id, disabled: !!action.busy, buttonClassName: 'w-full min-h-11 sm:w-auto sm:min-h-0' };
    return row.state === 'accepted' ? (
      <ConfirmButton
        {...shared}
        label={t('collaborations.remove')}
        title={t('collaborations.removeTitle', names)}
        body={t('collaborations.removeBody', names)}
        bullets={[t('collaborations.removeTold'), t('collaborations.removeAgain')]}
        confirmLabel={t('collaborations.remove')}
        withReason
        reasonHint={t('collaborations.reasonHint')}
        reasonMinLength={COLLABORATION_REMOVE_REASON.min}
        reasonMaxLength={COLLABORATION_REMOVE_REASON.max}
        testId="collaboration-remove"
        onConfirm={(reason) => finish(row, reason)}
      />
    ) : (
      <ConfirmButton
        {...shared}
        label={t('collaborations.cancel')}
        title={t('collaborations.cancelTitle', names)}
        body={t('collaborations.cancelBody', names)}
        confirmLabel={t('collaborations.cancel')}
        cancelLabel={t('collaborations.keep')}
        testId="collaboration-cancel"
        onConfirm={() => finish(row)}
      />
    );
  }

  const ofVideo = of === 'videos';
  return (
    <SectionCard help={ofVideo ? 'videos.collaborations' : 'channels.collaborations'} title={t(ofVideo ? 'collaborations.title' : 'collaborations.channelTitle')} id="collaborations" testId="collaborations">
      <p className="mb-4 text-sm text-fg-muted">{t(ofVideo ? 'collaborations.hint' : 'collaborations.channelHint')}</p>
      <ActionFeedback error={action.error} message={action.message} />
      {!page ? (
        <ErrorAlert testId="collaborations-error">{t('collaborations.loadFailed')}</ErrorAlert>
      ) : rows.length === 0 ? (
        <p className="text-sm text-fg-muted" data-testid="collaborations-none">{t(ofVideo ? 'collaborations.none' : 'collaborations.channelNone')}</p>
      ) : (
        <ul className="divide-y divide-border">
          {rows.map((row) => (
            <li key={row.id} className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between" data-testid="collaboration-row" data-state={row.state}>
              <div className="min-w-0 space-y-1 text-sm">
                {ofVideo ? (
                  <p>{channelLink(row.channel)}</p>
                ) : (
                  <>
                    <p>
                      {row.item.kind === 'video' ? (
                        <Link href={`/videos/${encodeURIComponent(row.item.id)}`} className={`${linkClass} [overflow-wrap:anywhere]`} dir="auto" title={row.item.title ? undefined : row.item.id}>
                          {itemTitle(row.item)}
                        </Link>
                      ) : (
                        <span className="text-fg [overflow-wrap:anywhere]" dir="auto">{itemTitle(row.item)}</span>
                      )}
                    </p>
                    <p className="text-fg-muted">
                      {row.ownerChannel.id === id
                        ? fillNodes(t('collaborations.invited'), { channel: channelLink(row.channel) })
                        : fillNodes(t('collaborations.onVideoOf'), { channel: channelLink(row.ownerChannel) })}
                    </p>
                  </>
                )}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-fg-muted">
                  <Chip help="videos.collaboration-state" tone={STATE_TONE[row.state] ?? 'neutral'} testId="collaboration-state">{t(`collaborations.states.${row.state}`)}</Chip>
                  <span>{fillNodes(t('collaborations.since'), { date: <LocalTime value={row.since} /> })}</span>
                  {row.by && (
                    <span>
                      {fillNodes(t('collaborations.by'), {
                        person: (
                          <Link href={`/users/${encodeURIComponent(row.by.id)}`} className={`${linkClass} [overflow-wrap:anywhere]`} dir="auto">
                            {row.by.name || t('auditLog.unknownUser')}
                          </Link>
                        ),
                      })}
                    </span>
                  )}
                  {row.analytics && <span>{t('collaborations.analytics')}</span>}
                </div>
              </div>
              {endButton(row)}
            </li>
          ))}
        </ul>
      )}
      {cursor && (
        <button type="button" className={`${smallButtonClass} mt-4`} disabled={!!action.busy} onClick={() => void loadMore()} data-testid="collaborations-more">
          {action.busy === 'more' ? t('content.working') : t('collaborations.loadMore')}
        </button>
      )}
    </SectionCard>
  );
}
