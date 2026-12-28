'use client';

/** Settings > Collaborations: who may invite the channel, where joined videos show, and the channels it turned away. */
import { useCallback, useEffect, useState } from 'react';
import { COLLABORATION_AUDIENCES, type CollaborationAudience } from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { OptionCard } from '@/components/ui/OptionCard';
import { PageSave } from '@/components/common/PageSave';
import { Switch } from '@/components/common/Switch';
import { useLanguage } from '@/hooks/useLanguage';
import { collaborationErrorText, getCollaborationSettings, saveCollaborationSettings, type CollaborationSettings as Settings } from '@/lib/collaborations/api';
import { toCreditChannel } from '@/lib/collaborations/field';
import { formatHandle } from '@/lib/channel-url';
import { logger } from '@/lib/logger-client';
import { ChannelPicture } from './ChannelPicture';
import { collaborationTexts } from './strings';

const CARD = 'rounded-xl border border-border bg-card p-4 text-card-foreground md:p-6';

export function CollaborationSettings({ channelId }: { channelId: string }) {
  const { t, lang } = useLanguage();
  const text = collaborationTexts(lang);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [failed, setFailed] = useState(false);
  const [whoCanInvite, setWho] = useState<CollaborationAudience>('anyone');
  const [showInTabs, setShow] = useState(true);
  const [allow, setAllow] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; failed?: boolean } | null>(null);

  const take = (answer: Settings) => {
    setSettings(answer);
    setWho(answer.whoCanInvite);
    setShow(answer.showInTabs);
    setAllow([]);
  };
  const [more, setMore] = useState(false);
  /** The next page of refused channels; what is changed in the form stays as it is */
  const loadMore = async (cursor: string) => {
    setMore(true);
    try {
      const page = await getCollaborationSettings(channelId, cursor);
      setSettings((current) => current && { ...current, refusedChannels: [...current.refusedChannels, ...page.refusedChannels.filter((one) => !current.refusedChannels.some((other) => other.id === one.id))], refusedCursor: page.refusedCursor });
    } catch (error) {
      logger.warn('[collaborations] Refused channels not loaded', { channelId, error });
      setNotice({ text: text.loadFailed, failed: true });
    } finally {
      setMore(false);
    }
  };
  const load = useCallback(async () => {
    setFailed(false);
    try {
      take(await getCollaborationSettings(channelId));
    } catch (error) {
      logger.warn('[collaborations] Settings not loaded', { channelId, error });
      setFailed(true);
    }
  }, [channelId]);
  useEffect(() => { void load(); }, [load]);

  if (failed) return <div role="alert" className="flex flex-wrap items-center gap-3 text-sm"><p>{text.loadFailed}</p><Button variant="outline" className="min-h-11!" onClick={() => void load()}>{t.common.retry}</Button></div>;
  if (!settings) return <div role="status" aria-label={t.common.loading} className="max-w-3xl space-y-4">{[0, 1].map((i) => <div key={i} className="h-40 animate-pulse rounded-xl bg-muted motion-reduce:animate-none" />)}</div>;

  const dirty = whoCanInvite !== settings.whoCanInvite || showInTabs !== settings.showInTabs || allow.length > 0;
  const help = { anyone: text.anyoneHelp, subscribed: text.subscribedHelp, nobody: text.nobodyHelp };
  const save = async () => {
    setSaving(true);
    setNotice(null);
    try {
      take(await saveCollaborationSettings(channelId, { whoCanInvite, showInTabs, ...(allow.length ? { allowChannels: allow } : {}) }));
      setNotice({ text: text.saved });
    } catch (error) {
      logger.warn('[collaborations] Settings not saved', { channelId, error });
      setNotice({ text: collaborationErrorText(error, lang), failed: true });
    } finally {
      setSaving(false);
    }
  };
  return (
    <form className="max-w-3xl space-y-4" data-testid="collaboration-settings" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <h2 className="text-lg font-semibold text-foreground">{text.settingsTitle}</h2>
      <fieldset className={CARD}>
        <legend className="float-start mb-3 text-base font-semibold text-foreground">{text.whoCanInvite}</legend>
        <div className="clear-both grid gap-2">
          {COLLABORATION_AUDIENCES.map((value) => <OptionCard key={value} name="who-can-invite" value={value} checked={whoCanInvite === value} onSelect={() => setWho(value)} title={text[value]} help={help[value]} />)}
        </div>
      </fieldset>
      <label className={`${CARD} flex cursor-pointer items-center gap-4`}>
        <span className="min-w-0 flex-1"><span className="block text-base font-semibold text-foreground">{text.showInTabs}</span><span className="mt-1 block text-sm text-muted-foreground">{text.showInTabsHelp}</span></span>
        <Switch checked={showInTabs} onCheckedChange={setShow} aria-label={text.showInTabs} />
      </label>
      <section className={CARD} aria-label={text.refusedChannels}>
        <h3 className="text-base font-semibold text-foreground">{text.refusedChannels}</h3>
        {settings.refusedChannels.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">{text.noRefused}</p> : (
          <ul className="mt-2 divide-y divide-border">
            {settings.refusedChannels.map((wire) => {
              const channel = toCreditChannel(wire, lang);
              const allowed = allow.includes(channel.id);
              return (
                <li key={channel.id} className="flex items-center gap-3 py-2">
                  <ChannelPicture channel={channel} size={40} />
                  <span className="min-w-0 flex-1"><bdi className="line-clamp-2 text-start text-sm font-medium text-foreground [overflow-wrap:anywhere] sm:line-clamp-1" title={channel.name}>{channel.name}</bdi>{channel.handle && <span className="block truncate text-xs text-muted-foreground"><bdi dir="ltr">{formatHandle(channel.handle)}</bdi></span>}</span>
                  {allowed ? <span className="shrink-0 text-xs text-muted-foreground">{text.allowed}</span> : <Button type="button" variant="outline" className="min-h-11! shrink-0" onClick={() => setAllow([...allow, channel.id])}>{text.allowAgain}</Button>}
                </li>
              );
            })}
          </ul>
        )}
        {settings.refusedCursor && <Button type="button" variant="outline" className="mt-2 min-h-11!" disabled={more || saving} onClick={() => void loadMore(settings.refusedCursor!)}>{text.loadMore}</Button>}
      </section>
      <PageSave className="justify-end">
        {notice && <p role={notice.failed ? 'alert' : 'status'} className={notice.failed ? 'text-sm text-[var(--fanous-color-error-text)]' : 'text-sm text-[var(--fanous-color-success-text)]'}>{notice.text}</p>}
        <Button type="submit" className="min-h-11!" disabled={!dirty || saving}>{t.common.save}</Button>
      </PageSave>
    </form>
  );
}
