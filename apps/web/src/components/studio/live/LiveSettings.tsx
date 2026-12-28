'use client';

/** The settings of one stream or premiere, changed on its own page (wiki E17). The chat's apply at once. */
import { useId, useState, type FormEvent } from 'react';
import { tagFieldTranslations } from '@al-ummah/shared-types';
import { TagField } from '@/components/tags/TagField';
import { byLanguage } from '@/hooks/useTagsFromVideo';
import { commitTags, tagProblem, tagsOf } from '@/lib/tags/field';
import { CollaboratorsField } from '@/components/collaborations/CollaboratorsField';
import { collaborationTexts } from '@/components/collaborations/strings';
import { useCollaborators } from '@/hooks/useCollaborators';
import { CollaborationError, collaborationErrorText } from '@/lib/collaborations/api';
import { PageSave } from '@/components/common/PageSave';
import { Switch } from '@/components/common/Switch';
import { Button } from '@/components/ui/button';
import { useLanguage } from '@/hooks/useLanguage';
import { LiveApiError, saveChatSettings, saveThumbnail, updateStream, type LiveStreamRow } from '@/lib/live/api';
import { logger } from '@/lib/logger-client';
import type { LiveOffers } from '@/lib/studio/nav';
import { LiveOptionsFields, optionsOf } from './LiveOptionsFields';
import { StartFields, readStart, startOf } from './StartFields';
import { ThumbnailField, type ThumbnailChange } from './ThumbnailField';
import { apiErrorMessage } from '@/lib/brand';
import { creatorRefusalMessage } from '@/lib/upload/friendly-error';

export function LiveSettings({ stream, offers, recorded = false, onSaved }: { stream: LiveStreamRow; offers: LiveOffers; /** It ended and its recording is ready: other channels can be named on it */ recorded?: boolean; onSaved: () => void }) {
  const { t, lang } = useLanguage();
  const text = t.studio.live.apps;
  const id = useId();
  const premiere = stream.kind === 'premiere';
  // Its time can be changed until it starts
  const timed = stream.status === 'scheduled' && (premiere || offers.schedule);
  const [start, setStart] = useState(() => startOf(stream.scheduledStartTime));
  // A premiere is for everyone
  const [isPrivate, setIsPrivate] = useState(stream.isPrivate === true);
  const [tags, setTags] = useState(() => tagsOf(stream.tags));
  const [options, setOptions] = useState(() => optionsOf(stream));
  const collabOn = offers.collaborations === true && recorded && !premiere && !!stream.channelId;
  const collab = useCollaborators({ itemId: stream.id, kind: 'stream', channelId: stream.channelId ?? '', enabled: collabOn, lang });
  const [thumbnail, setThumbnail] = useState<ThumbnailChange>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; bad?: boolean } | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const before = optionsOf(stream);
    const patch: Parameters<typeof updateStream>[1] = {};
    const was = startOf(stream.scheduledStartTime);
    if (timed && (start.date !== was.date || start.time !== was.time)) {
      const at = readStart(start);
      if (at === 'past') return setNotice({ text: text.timeTooSoon, bad: true });
      if (typeof at === 'string') return setNotice({ text: text.timeRequired, bad: true });
      patch.scheduledStartTime = at.iso;
    }
    if (!premiere && isPrivate !== (stream.isPrivate === true)) patch.isPrivate = isPrivate;
    const settled = commitTags(tags);
    setTags(settled);
    if (tagProblem(settled)) {
      document.getElementById(`${id}-tags`)?.focus();
      return setNotice({ text: tagFieldTranslations(lang).notAdded, bad: true });
    }
    if (JSON.stringify(settled.tags) !== JSON.stringify(stream.tags ?? [])) patch.tags = settled.tags;
    if (offers.events && options.eventType !== before.eventType) patch.eventType = options.eventType;
    const chat = offers.chat && JSON.stringify(options.chat) !== JSON.stringify(before.chat) ? options.chat : null;
    setBusy(true);
    setNotice(null);
    try {
      if (Object.keys(patch).length) await updateStream(stream.id, patch);
      if (chat) await saveChatSettings(stream.id, chat);
      if (thumbnail) {
        await saveThumbnail(stream.id, thumbnail === 'remove' ? null : thumbnail.file);
        setThumbnail(null);
      }
      if (collab.dirty && !(await collab.save())) {
        // The rest is saved; the channel stays marked in the field
        setNotice({ text: collaborationTexts(lang).notInvited, bad: true });
        return onSaved();
      }
      setNotice({ text: text.saved });
      onSaved();
    } catch (error) {
      if (error instanceof CollaborationError) {
        logger.warn('[StudioLive] Collaborators not saved', { streamId: stream.id, error });
        return setNotice({ text: collaborationErrorText(error, lang), bad: true });
      }
      const api = error instanceof LiveApiError ? error : null;
      if (!api?.code) logger.error('[StudioLive] Settings not saved', { streamId: stream.id, error });
      // The upload limit says how long to wait
      const limit = api && thumbnail ? creatorRefusalMessage(t, { code: api.code ?? undefined, retryAfter: api.retryAfter ?? undefined }, lang) : null;
      setNotice({ text: limit || apiErrorMessage(api?.code ?? '', api?.status ?? 0, lang), bad: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby={`${id}-title`} className="mb-6 rounded-lg border border-border bg-card p-4" data-testid="studio-live-settings">
      <h2 id={`${id}-title`} className="mb-3 text-base font-semibold text-foreground">{text.settings}</h2>
      <form className="grid gap-4" onSubmit={(e) => void submit(e)} noValidate>
        <ThumbnailField stream={stream} value={thumbnail} onChange={setThumbnail} disabled={busy} />
        {!premiere && <TagField isStream value={tags} onChange={setTags} channelId={stream.channelId} video={{ title: byLanguage(stream.title ?? ''), description: byLanguage(stream.description ?? '') }} disabled={busy} inputId={`${id}-tags`} testId="studio-live-settings-tags" />}
        {!premiere && (
          <div className="flex items-center gap-3">
            <Switch id={`${id}-private`} checked={isPrivate} onCheckedChange={setIsPrivate} disabled={busy} aria-labelledby={`${id}-private-label`} aria-describedby={`${id}-private-hint`} data-testid="studio-live-settings-private" />
            <div>
              <span id={`${id}-private-label`} className="text-sm font-medium text-foreground">{t.studio.live.form.private}</span>
              <p id={`${id}-private-hint`} className="text-xs text-muted-foreground">{t.studio.live.form.privateHint}</p>
            </div>
          </div>
        )}
        {timed && <StartFields value={start} onChange={setStart} required={premiere} />}
        {(offers.events || offers.chat) && <LiveOptionsFields value={options} onChange={setOptions} offers={offers} />}
        {collabOn && <CollaboratorsField channelId={stream.channelId!} rows={collab.rows} onChange={collab.setRows} max={collab.max} status={collab.status} onRetry={() => void collab.retry()} kids={stream.madeForKids === true} sharesAnalytics={false} disabled={busy} />}
        <PageSave>
          <p role="status" className={`text-sm empty:hidden ${notice?.bad ? 'text-[var(--fanous-color-error-text)]' : 'text-muted-foreground'}`} data-testid="studio-live-settings-notice">{notice?.text ?? ''}</p>
          <Button type="submit" variant="outline" disabled={busy} className="min-h-11" data-testid="studio-live-save">{busy ? text.saving : text.save}</Button>
        </PageSave>
      </form>
    </section>
  );
}
