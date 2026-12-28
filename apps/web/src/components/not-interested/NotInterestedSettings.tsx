'use client';

/**
 * Settings › Not interested (Epic 29.11): the videos the viewer asked not to be suggested, newest first, each
 * with "Suggest again". Signed in, the account's list; signed out, this device's, and it says so.
 */
import { useCallback, useEffect, useState } from 'react';
import { EyeOff } from 'lucide-react';
import { fillTemplate, getLocalizedValue } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import VideoThumbnail from '@/components/VideoThumbnail';
import { Button } from '@/components/ui/button';
import { useOptionalAuth } from '@/components/AuthProvider/authContext';
import { useLanguage } from '@/hooks/useLanguage';
import { ChannelNames } from '@/components/collaborations/ChannelCredit';
import { creditChannels } from '@/lib/collaborations/credit';
import { fetchAccountList, fetchDeviceVideos, type NotInterestedItem } from '@/lib/not-interested/api';
import { readDeviceList } from '@/lib/not-interested/device';
import { showUndoToast } from '@/lib/undo-toast';
import { useNotInterestedList } from './NotInterestedProvider';

export function NotInterestedSettings() {
  const { t, lang, isRTL } = useLanguage();
  const text = t.homeFeed;
  const { user } = useOptionalAuth();
  const signedIn = !!user;
  const list = useNotInterestedList();
  /** null while reading */
  const [rows, setRows] = useState<NotInterestedItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const read = useCallback(async () => {
    setRows(null);
    setFailed(false);
    const device = signedIn ? [] : readDeviceList();
    const items = signedIn ? await fetchAccountList() : device.length ? await fetchDeviceVideos(device) : [];
    setFailed(!items);
    setRows(items ?? []);
  }, [signedIn]);

  useEffect(() => {
    void read();
  }, [read]);

  const suggestAgain = async (id: string) => {
    setBusy(id);
    const done = !!(await list?.restore(id));
    setBusy(null);
    if (done) setRows((current) => current?.filter((row) => row.id !== id) ?? null);
    showUndoToast({ message: done ? text.shownAgain : text.hideFailed, dismissLabel: text.dismiss, testId: 'not-interested-toast' });
  };

  return (
    <div className="min-h-screen bg-background" dir={isRTL ? 'rtl' : 'ltr'}>
      <div className="container mx-auto max-w-3xl px-4 py-6 md:py-8">
        <h1 className="flex items-center gap-3 text-2xl font-bold text-foreground md:text-3xl">
          <EyeOff className="h-7 w-7 text-[var(--inline-edit-ring)]" aria-hidden="true" />
          {text.settingsTitle}
        </h1>
        <p className="mt-1 text-muted-foreground">{text.settingsDescription}</p>
        {!signedIn && <p className="mt-3 text-sm text-muted-foreground" data-testid="not-interested-device-note">{text.signedOutNote}</p>}

        <div className="mt-6">
          {failed ? (
            <div className="c flex flex-col items-center gap-3 p-6 text-center" role="alert">
              <p className="text-sm text-muted-foreground">{text.settingsLoadFailed}</p>
              <Button variant="outline" size="sm" onClick={() => void read()}>{t.common.retry}</Button>
            </div>
          ) : rows === null ? (
            <p className="text-sm text-muted-foreground" role="status">{t.common.loading}</p>
          ) : rows.length === 0 ? (
            <p className="c p-6 text-center text-sm text-muted-foreground" data-testid="not-interested-empty">{text.settingsEmpty}</p>
          ) : (
            <ul className="flex flex-col gap-2" aria-label={text.settingsTitle} data-testid="not-interested-list">
              {rows.map(({ id, video }) => {
                const title = video ? getLocalizedValue(video.titleLocalized, video.title, lang) : text.unavailable;
                return (
                  <li key={id} className="c flex flex-wrap items-center gap-3 p-3" data-testid="not-interested-video" data-id={id}>
                    <span className="w-28 shrink-0 overflow-hidden rounded-md" aria-hidden="true">
                      <VideoThumbnail src={video?.thumbnailUrl} alt="" className="aspect-video" />
                    </span>
                    <span className="min-w-0 flex-1 basis-40">
                      {video ? (
                        <Link href={`/${lang}/video/${encodeURIComponent(id)}`} dir="auto" className="own-dir line-clamp-2 font-semibold text-foreground hover:underline">{title}</Link>
                      ) : (
                        <span className="block font-semibold text-foreground">{title}</span>
                      )}
                      {video && <ChannelNames channels={creditChannels(video, lang)} className="text-xs text-muted-foreground" />}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      className="ms-auto"
                      disabled={busy === id}
                      onClick={() => void suggestAgain(id)}
                      aria-label={fillTemplate(lang, text.showAgainLabel, { title })}
                      data-testid="not-interested-show-again"
                    >
                      {text.showAgain}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
