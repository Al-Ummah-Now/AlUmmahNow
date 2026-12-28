'use client';

/**
 * Studio > Content > Collaborations: the invitations waiting for this channel, and the videos it joined.
 * Only the owner and admins answer or leave (`canAnswer`); everyone on the channel can look.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { BarChart3, Clock, LogOut, Play, Users, VideoOff } from 'lucide-react';
import { fillTemplate, formatNumber } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { ChannelLine } from './ChannelLine';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Switch } from '@/components/common/Switch';
import VideoThumbnail from '@/components/VideoThumbnail';
import { useLanguage } from '@/hooks/useLanguage';
import { daysUntil } from '@/lib/channels/team';
import { CollaborationError, answerCollaboration, collaborationErrorText, getCollaboration, getCollaborationPreview, getCollaborations, getPreviewCaptions, type Collaboration, type CollaborationPreview, type CollaborationView } from '@/lib/collaborations/api';
import { toCreditChannel } from '@/lib/collaborations/field';
import { formatAbsoluteDateTime } from '@/lib/format/videoMeta';
import { playbackList } from '@/lib/video/delivery';
import { getSubtitleLabel, type PlayerTextTrack } from '@/lib/video/subtitle-tracks';
import { joinMeta } from '@/lib/i18n/meta-separator';
import { logger } from '@/lib/logger-client';
import { pluralText } from '@/lib/notifications/toast-queue';
import { filterToggle } from '@/lib/studio/filter-state';
import { cn } from '@/lib/utils';
import { SHEET_CLASS } from './ChannelsSheet';
import { collaborationTexts } from './strings';

const CustomVideoPlayer = dynamic(() => import('@/components/VideoPlayer').then((m) => m.CustomVideoPlayer), { ssr: false });

type Lang = 'en' | 'ar';
const titleOf = (item: Collaboration, lang: string) => item.item?.titleLocalized?.[lang] || item.item?.title || '';
/** A name inside a sentence keeps its own direction */
const isolated = (name: string) => `\u2068${name}\u2069`;
const watchHref = (item: NonNullable<Collaboration['item']>, lang: string) => `/${lang}/${item.kind === 'stream' ? 'live' : 'video'}/${encodeURIComponent(item.id)}`;

interface CardProps {
  row: Collaboration;
  view: CollaborationView;
  /** Where this video's shared numbers are */
  analyticsHref: string;
  busy: boolean;
  onOpen: () => void;
  onAccept: () => void;
  onDecline: () => void;
  onLeave: () => void;
}

function Card({ row, view, analyticsHref, busy, onOpen, onAccept, onDecline, onLeave }: CardProps) {
  const { t, lang } = useLanguage();
  const text = collaborationTexts(lang);
  const owner = toCreditChannel(row.ownerChannel, lang);
  const title = titleOf(row, lang);
  const days = row.expiresAt ? daysUntil(row.expiresAt) : 0;
  const { item } = row;
  const publishes = item?.scheduledFor && Date.parse(item.scheduledFor) > Date.now() ? item.scheduledFor : null;
  const picture = (
    <>
      {item ? <VideoThumbnail src={item.thumbnailUrl} alt="" className="aspect-video rounded-lg" /> : <span className="grid aspect-video place-items-center rounded-lg bg-muted text-muted-foreground"><VideoOff aria-hidden="true" className="size-6" /></span>}
    </>
  );
  return (
    <li className="c grid gap-x-4 gap-y-3 p-3 sm:grid-cols-[13rem_minmax(0,1fr)] sm:p-4" data-testid="collaboration" data-state={row.state}>
      {item && view === 'invitations'
        ? <button type="button" onClick={onOpen} aria-label={`${text.preview}: ${title}`} className="group relative self-start rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{picture}<span aria-hidden="true" className="absolute bottom-2 start-2 inline-flex items-center gap-1.5 rounded-full bg-[color-mix(in_srgb,var(--fanous-c-nav-bg)_88%,transparent)] px-2.5 py-1 text-xs font-semibold text-[var(--fanous-c-nav-text)]"><Play className="size-3 fill-current" />{text.watchFirst}</span></button>
        : item ? <div className="relative self-start"><Link href={watchHref(item, lang)} tabIndex={-1} aria-hidden="true" className="block">{picture}</Link></div>
          : <div className="relative self-start">{picture}</div>}
      <div className="flex min-w-0 flex-col gap-2">
        {item ? <h3 dir="auto" className="own-dir line-clamp-2 text-base font-semibold text-foreground [overflow-wrap:anywhere]">{view === 'joined' ? <Link href={watchHref(item, lang)} className="hover:text-[var(--fanous-color-link)]">{title}</Link> : title}</h3>
          : <p className="text-sm text-muted-foreground">{text.noItem}</p>}
        <ChannelLine channel={owner} template={view === 'invitations' ? text.invitedBy : text.ownedBy} />
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {publishes && <span>{fillTemplate(lang, text.goesPublic, { date: formatAbsoluteDateTime(publishes, lang as Lang) })}</span>}
          {view === 'invitations' && row.expiresAt && <span className="inline-flex items-center gap-1"><Clock aria-hidden="true" className="size-3.5" />{days > 0 ? pluralText(t.channelRoles.expiresIn, days, lang) : t.channelRoles.expiresToday}</span>}
        </p>
        <div className="mt-auto flex flex-wrap gap-2 pt-1 sm:justify-end">
          {view === 'invitations' ? row.canAnswer ? (
            <>
              <Button type="button" variant="outline" className="min-h-11! max-sm:flex-1" disabled={busy} onClick={onDecline} data-testid="collab-decline">{text.decline}</Button>
              <Button type="button" className="min-h-11! max-sm:flex-1" disabled={busy || !item} aria-busy={busy || undefined} onClick={onAccept} data-testid="collab-accept">{text.accept}</Button>
            </>
          ) : <p className="text-xs text-muted-foreground">{text.ownerDecides}</p> : (
            <>
              {row.canAnswer && row.analytics && item?.kind === 'video' && <Button asChild variant="outline" className="min-h-11! max-sm:flex-1"><Link href={analyticsHref} aria-label={joinMeta(lang, [text.analytics, title], '·')} data-testid="collab-analytics"><BarChart3 aria-hidden="true" className="size-4" />{text.analytics}</Link></Button>}
              {row.canAnswer && <Button type="button" variant="outline" className="min-h-11! max-sm:flex-1" disabled={busy} onClick={onLeave} data-testid="collab-leave"><LogOut aria-hidden="true" className="size-4 rtl:-scale-x-100" />{text.leave}</Button>}
            </>
          )}
        </div>
      </div>
    </li>
  );
}

/** Tracks loaded at once: the video's own default, the page's language, then English and Arabic, then the rest */
const PREVIEW_TRACKS = 5;
type PreviewCaption = NonNullable<CollaborationPreview['captions']>[number];

/** The preview's captions, each fetched with the person's token; one that fails is left out. */
function usePreviewCaptions(channelId: string, preview: CollaborationPreview | null, lang: string): PlayerTextTrack[] {
  const [tracks, setTracks] = useState<PlayerTextTrack[]>([]);
  useEffect(() => {
    let gone = false;
    const urls: string[] = [];
    const order = (caption: PreviewCaption) => (caption.isDefault ? 0 : caption.language === lang ? 1 : caption.language === 'en' || caption.language === 'ar' ? 2 : 3);
    const wanted = [...(preview?.captions ?? [])].sort((a, b) => order(a) - order(b)).slice(0, PREVIEW_TRACKS);
    void Promise.all(wanted.map(async (caption): Promise<PlayerTextTrack | null> => {
      try {
        const src = await getPreviewCaptions(channelId, caption.url);
        if (gone) URL.revokeObjectURL(src);
        else urls.push(src);
        return { src, srclang: caption.language, label: getSubtitleLabel(caption.language, lang, caption.labelLocalized?.[lang] ?? caption.label), kind: 'subtitles', default: caption.isDefault };
      } catch (error) {
        logger.warn('[collaborations] Preview captions not loaded', { language: caption.language, error });
        return null;
      }
    })).then((loaded) => { if (!gone && loaded.length) setTracks(loaded.filter((track) => track !== null)); });
    return () => {
      gone = true;
      urls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [channelId, preview, lang]);
  return tracks;
}

function PreviewDialog({ channelId, row, busy, onClose, onAccept, onDecline }: { channelId: string; row: Collaboration; busy: boolean; onClose: () => void; onAccept: () => void; onDecline: () => void }) {
  const { t, lang } = useLanguage();
  const text = collaborationTexts(lang);
  const [preview, setPreview] = useState<CollaborationPreview | 'loading' | 'failed'>('loading');
  useEffect(() => {
    let gone = false;
    getCollaborationPreview(channelId, row.id).then((answer) => { if (!gone) setPreview(answer); }, (error: unknown) => {
      logger.warn('[collaborations] Preview not loaded', { id: row.id, error });
      if (!gone) setPreview('failed');
    });
    return () => { gone = true; };
  }, [channelId, row.id]);
  const tracks = usePreviewCaptions(channelId, typeof preview === 'object' ? preview : null, lang);
  const ready = typeof preview === 'object' && (preview.sources.length > 0 || !!preview.playUrl) ? preview : null;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className={cn(SHEET_CLASS, 'sm:max-w-2xl')} aria-describedby={undefined} data-testid="collab-preview">
        <DialogTitle dir="auto" className="own-dir line-clamp-2 pe-10 leading-snug">{titleOf(row, lang)}</DialogTitle>
        <div className="aspect-video overflow-hidden rounded-lg bg-[var(--fanous-c-nav-bg)]">
          {ready ? <CustomVideoPlayer videoId={row.item?.id ?? row.id} sources={playbackList(ready)} poster={ready.thumbnailUrl} textTracks={tracks} lang={lang} enableAnalytics={false} enableWebSocket={false} enableWatchProgress={false} />
            : <p role="status" className="grid h-full place-items-center px-6 text-center text-sm text-[var(--fanous-c-nav-text)]">{preview === 'loading' ? t.common.loading : preview === 'failed' ? text.noItem : text.notReady}</p>}
        </div>
        <ChannelLine channel={toCreditChannel(row.ownerChannel, lang)} template={text.invitedBy} />
        <p className="text-sm text-muted-foreground">{text.invitationsHelp}</p>
        {row.canAnswer ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" className="min-h-11! max-sm:flex-1" disabled={busy} onClick={onDecline}>{text.decline}</Button>
            <Button type="button" className="min-h-11! max-sm:flex-1" disabled={busy} onClick={onAccept}>{text.accept}</Button>
          </div>
        ) : <p className="text-sm text-muted-foreground">{text.ownerDecides}</p>}
      </DialogContent>
    </Dialog>
  );
}

function DeclineDialog({ row, busy, onClose, onDecline }: { row: Collaboration; busy: boolean; onClose: () => void; onDecline: (refuse: boolean) => void }) {
  const { t, lang } = useLanguage();
  const text = collaborationTexts(lang);
  const id = useId();
  const [refuse, setRefuse] = useState(false);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className={SHEET_CLASS} data-testid="collab-decline-dialog">
        <DialogTitle className="pe-10">{text.declineTitle}</DialogTitle>
        <DialogDescription>{fillTemplate(lang, text.declineBody, { channel: isolated(toCreditChannel(row.ownerChannel, lang).name) })}</DialogDescription>
        <label className="flex min-h-11! cursor-pointer items-center gap-4 rounded-lg border border-border p-3">
          <span className="min-w-0 flex-1"><span className="block text-sm font-medium text-foreground">{text.refuseChannel}</span><span id={id} className="mt-0.5 block text-xs text-muted-foreground">{text.refuseHelp}</span></span>
          <Switch checked={refuse} onCheckedChange={setRefuse} aria-label={text.refuseChannel} aria-describedby={id} />
        </label>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className="min-h-11! max-sm:flex-1" onClick={onClose}>{t.common.cancel}</Button>
          <Button type="button" className="min-h-11! max-sm:flex-1" disabled={busy} onClick={() => onDecline(refuse)} data-testid="collab-decline-confirm">{text.decline}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** `open`: the collaboration a link or notice opened. It comes first, or the page says it is no longer open. */
export function CollaborationsTab({ locale, channelId, view, open }: { locale: string; channelId: string; view: CollaborationView; open?: string }) {
  const { t, lang } = useLanguage();
  const text = collaborationTexts(lang);
  const base = `/${locale}/studio/${encodeURIComponent(channelId)}/content/collaborations`;
  const [rows, setRows] = useState<Collaboration[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(0);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [notice, setNotice] = useState<{ text: string; failed?: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [opened, setOpened] = useState<{ row: Collaboration; dialog: 'preview' | 'decline' } | null>(null);
  const { confirm, dialog } = useConfirm();

  // Until something is answered here; after that the list is the answer
  const linked = useRef(open);
  const load = useCallback(async (from?: string) => {
    if (!from) setStatus('loading');
    try {
      const [page, first] = await Promise.all([
        getCollaborations(channelId, view, from),
        !from && linked.current ? getCollaboration(channelId, linked.current).catch((error: unknown) => {
          if (error instanceof CollaborationError && error.status === 404) return 'closed' as const;
          throw error;
        }) : null,
      ]);
      const shown = first && first !== 'closed' && first.channel.id === channelId && first.state === (view === 'joined' ? 'accepted' : 'waiting') ? [first] : [];
      if (first && !shown.length) setNotice({ text: text.invitationClosed, failed: true });
      setRows((current) => {
        const before = from ? current : shown;
        return [...before, ...page.items.filter((item) => !before.some((other) => other.id === item.id))];
      });
      setCursor(page.cursor);
      setWaiting(page.waiting);
      setStatus('ready');
    } catch (error) {
      logger.warn('[collaborations] List not loaded', { channelId, view, error });
      if (from) setNotice({ text: text.loadFailed, failed: true });
      else setStatus('failed');
    }
  }, [channelId, view, text]);
  useEffect(() => { void load(); }, [load]);

  const answer = async (row: Collaboration, action: 'accept' | 'decline' | 'withdraw', done: string, refuse = false) => {
    setBusy(row.id);
    setNotice(null);
    linked.current = undefined;
    try {
      await answerCollaboration(channelId, row.id, action, refuse);
      setRows((current) => current.filter((item) => item.id !== row.id));
      if (action !== 'withdraw') setWaiting((count) => Math.max(0, count - 1));
      setNotice({ text: fillTemplate(lang, done, { title: isolated(titleOf(row, lang)) }) });
      setOpened(null);
    } catch (error) {
      logger.warn('[collaborations] Answer not saved', { id: row.id, action, error });
      const code = error instanceof CollaborationError ? error.code : undefined;
      setNotice({ text: code === 'item_not_ready' ? text.notReadyToJoin : code === 'invitation_closed' ? text.invitationClosed : code ? collaborationErrorText(error, lang) : text.actionFailed, failed: true });
      setOpened(null);
      void load();
    } finally {
      setBusy(null);
    }
  };
  const leave = async (row: Collaboration) => {
    const channel = isolated(toCreditChannel(row.ownerChannel, lang).name);
    // While the video can't be shown there is no title to name it by
    if (await confirm({ title: text.leaveTitle, description: fillTemplate(lang, row.item ? text.leaveBody : text.leaveBodyNoTitle, { title: isolated(titleOf(row, lang)), channel }), confirmLabel: text.leave, testId: 'collab-leave-dialog' })) await answer(row, 'withdraw', row.item ? text.leftNotice : text.leftNoticeNoTitle);
  };

  // The last row of a page was answered: the next page takes its place
  useEffect(() => { if (status === 'ready' && rows.length === 0 && cursor) void load(cursor); }, [status, rows.length, cursor, load]);

  const views: { id: CollaborationView; label: string; count?: number }[] = [{ id: 'invitations', label: text.invitations, count: waiting }, { id: 'joined', label: text.joined }];
  const empty = view === 'invitations' ? [text.noInvitations, text.noInvitationsHelp] : [text.noJoined, text.noJoinedHelp];
  return (
    <div className="max-w-4xl space-y-4" data-testid="studio-collaborations">
      <nav aria-label={text.tab} className="flex flex-wrap gap-2">
        {views.map((item) => (
          <Button key={item.id} asChild variant="outline" {...filterToggle(item.id === view, 'min-h-11! rounded-full')} aria-pressed={undefined}>
            <Link href={item.id === 'invitations' ? base : `${base}?view=joined`} aria-current={item.id === view ? 'page' : undefined} data-active={item.id === view ? 'true' : undefined}>
              {item.label}{item.count ? <span className="ms-1 grid h-5 min-w-5 place-items-center rounded-full bg-[var(--fanous-c-badge-live-bg)] px-1.5 text-xs font-bold text-[var(--fanous-c-badge-live-text)]">{formatNumber(lang, item.count)}</span> : null}
            </Link>
          </Button>
        ))}
      </nav>
      {notice && <p role={notice.failed ? 'alert' : 'status'} className={cn('rounded-lg px-4 py-3 text-sm', notice.failed ? 'bg-[color-mix(in_srgb,var(--fanous-color-error-fill)_14%,var(--fanous-color-surface))] text-[var(--fanous-color-error-text)]' : 'bg-[color-mix(in_srgb,var(--fanous-color-verified-fill)_16%,var(--fanous-color-surface))] text-[var(--fanous-color-success-text)]')}>{notice.text}</p>}
      {status === 'loading' && <ul role="status" aria-label={t.common.loading} className="space-y-4">{[0, 1].map((i) => <li key={i} className="c grid animate-pulse gap-4 p-4 motion-reduce:animate-none sm:grid-cols-[13rem_minmax(0,1fr)]"><span className="aspect-video rounded-lg bg-muted" /><span className="space-y-3"><span className="block h-5 w-3/4 rounded bg-muted" /><span className="block h-4 w-1/3 rounded bg-muted" /></span></li>)}</ul>}
      {status === 'failed' && <div role="alert" className="c flex flex-col items-center gap-3 px-4 py-10 text-center text-sm text-foreground"><p>{text.loadFailed}</p><Button type="button" variant="outline" className="min-h-11!" onClick={() => void load()}>{t.common.retry}</Button></div>}
      {status === 'ready' && rows.length === 0 && !cursor && <div className="c flex flex-col items-center gap-2 px-4 py-12 text-center"><Users aria-hidden="true" className="size-8 text-muted-foreground" /><p className="font-semibold text-foreground">{empty[0]}</p><p className="max-w-sm text-sm text-muted-foreground">{empty[1]}</p></div>}
      {status === 'ready' && rows.length > 0 && (
        <>
          {view === 'invitations' && <p className="max-w-2xl text-sm text-muted-foreground">{text.invitationsHelp}</p>}
          <ul className="space-y-4">
            {rows.map((row) => (
              <Card key={row.id} row={row} view={view} analyticsHref={`${base}/${encodeURIComponent(row.id)}/analytics`} busy={busy === row.id} onOpen={() => setOpened({ row, dialog: 'preview' })}
                onAccept={() => void answer(row, 'accept', text.acceptedNotice)} onDecline={() => setOpened({ row, dialog: 'decline' })} onLeave={() => void leave(row)} />
            ))}
          </ul>
          {cursor && <Button type="button" variant="outline" className="min-h-11!" onClick={() => void load(cursor)}>{text.loadMore}</Button>}
        </>
      )}
      {opened?.dialog === 'preview' && <PreviewDialog channelId={channelId} row={opened.row} busy={busy === opened.row.id} onClose={() => setOpened(null)} onAccept={() => void answer(opened.row, 'accept', text.acceptedNotice)} onDecline={() => setOpened({ row: opened.row, dialog: 'decline' })} />}
      {opened?.dialog === 'decline' && <DeclineDialog row={opened.row} busy={busy === opened.row.id} onClose={() => setOpened(null)} onDecline={(refuse) => void answer(opened.row, 'decline', text.declinedNotice, refuse)} />}
      {dialog}
    </div>
  );
}
