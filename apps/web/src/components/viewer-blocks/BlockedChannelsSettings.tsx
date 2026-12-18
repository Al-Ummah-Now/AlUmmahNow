'use client';

/**
 * Settings › Blocked channels (wiki AUN-VIEWER-BLOCKS): the channels and people the viewer blocked, newest
 * first, each with Unblock. Signed in, the names and pictures are read from the account's list; signed
 * out, the list is this device's and says so, and the names and pictures are read from the public channel
 * and profile data, so each shows in the page's language (the letter avatar follows the shown name).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Ban } from 'lucide-react';
import { fillTemplate } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { Button } from '@/components/ui/button';
import { useLanguage } from '@/hooks/useLanguage';
import { avatarInitial } from '@/lib/avatar-initial';
import { normalizeImageUrl } from '@/components/media/ProfileImages';
import { fetchBlockDetails, fetchBlocks, type DetailedBlockEntry } from '@/lib/viewer-blocks/api';
import { entryKey, entryName } from '@/lib/viewer-blocks/store';
import { useViewerBlocks } from './ViewerBlocksProvider';
import { useViewerBlocksText } from '@/components/viewer-blocks/useViewerBlocksText';

type Load = 'idle' | 'loading' | 'ready' | 'failed';

export function BlockedChannelsSettings() {
  const { lang, isRTL } = useLanguage();
  const blockText = useViewerBlocksText();
  const text = blockText;
  const { entries, signedIn, unblock } = useViewerBlocks();
  const [details, setDetails] = useState<Map<string, DetailedBlockEntry>>(new Map());
  const [load, setLoad] = useState<Load>('idle');
  const [busy, setBusy] = useState<string | null>(null);

  const read = useCallback(async () => {
    setLoad('loading');
    const list = await fetchBlocks({ details: true, lang });
    if (!list) {
      setLoad('failed');
      return;
    }
    setDetails(new Map(list.map((e) => [entryKey(e.kind, e.id), e])));
    setLoad('ready');
  }, [lang]);

  useEffect(() => {
    if (signedIn) void read();
    else setLoad('ready');
  }, [read, signedIn]);

  // Signed out: the list shows at once with the names it was saved with, then each takes its current name
  // in this language (a channel blocked on /en reads in Arabic on /ar). Read again only when the list changes.
  const guestKeys = signedIn ? '' : entries.map((e) => entryKey(e.kind, e.id)).join('|');
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  useEffect(() => {
    if (!guestKeys) return;
    let cancelled = false;
    void fetchBlockDetails(entriesRef.current, lang).then((list) => {
      if (!cancelled && list) setDetails(new Map(list.map((e) => [entryKey(e.kind, e.id), e])));
    });
    return () => {
      cancelled = true;
    };
  }, [guestKeys, lang]);

  const rows = useMemo(
    () =>
      entries.map((e) => {
        const detail = details.get(entryKey(e.kind, e.id));
        return { ...e, ...detail, name: detail?.name || entryName(e, lang) };
      }),
    [details, entries, lang],
  );

  const onUnblock = async (row: (typeof rows)[number]) => {
    const key = entryKey(row.kind, row.id);
    setBusy(key);
    try {
      await unblock(row.kind, row.id, row.name);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="min-h-screen bg-background" dir={isRTL ? 'rtl' : 'ltr'}>
      <div className="container mx-auto max-w-3xl px-4 py-6 md:py-8">
        <h1 className="flex items-center gap-3 text-2xl font-bold text-foreground md:text-3xl">
          <Ban className="h-7 w-7 text-[var(--inline-edit-ring)]" aria-hidden="true" />
          {text.settingsTitle}
        </h1>
        <p className="mt-1 text-muted-foreground">{text.settingsDescription}</p>
        {!signedIn && <p className="mt-3 text-sm text-muted-foreground" data-testid="blocked-channels-device-note">{text.signedOutNote}</p>}

        <div className="mt-6">
          {load === 'failed' && rows.length === 0 ? (
            <div className="c flex flex-col items-center gap-3 p-6 text-center" role="alert">
              <p className="text-sm text-muted-foreground">{text.settingsLoadFailed}</p>
              <Button variant="outline" size="sm" onClick={() => void read()}>{text.retry}</Button>
            </div>
          ) : rows.length === 0 ? (
            load === 'loading' ? (
              <p className="text-sm text-muted-foreground" role="status">{text.settingsLoading}</p>
            ) : (
              <p className="c p-6 text-center text-sm text-muted-foreground" data-testid="blocked-channels-empty">{text.settingsEmpty}</p>
            )
          ) : (
            <ul className="flex flex-col gap-2" aria-label={text.settingsTitle} data-testid="blocked-channels-list">
              {rows.map((row) => {
                const key = entryKey(row.kind, row.id);
                const name = row.name || text.unknownName;
                const avatar = row.avatarUrl ? normalizeImageUrl(row.avatarUrl) : null;
                return (
                  <li key={key} className="c flex items-center gap-3 p-3" data-testid="blocked-channel" data-kind={row.kind} data-id={row.id}>
                    <span className="grid h-10 w-10 shrink-0 place-items-center overflow-hidden rounded-full bg-muted text-sm font-semibold text-muted-foreground" aria-hidden="true" data-testid="blocked-channel-avatar">
                      {/* eslint-disable-next-line @next/next/no-img-element -- small avatar from the image CDN, sized by CSS */}
                      {avatar ? <img src={avatar} alt="" className="h-full w-full object-cover" /> : avatarInitial(name)}
                    </span>
                    <span className="min-w-0 flex-1">
                      {row.kind === 'channel' ? (
                        <Link href={`/${lang}/channels/${encodeURIComponent(row.id)}`} className="block truncate font-semibold text-foreground hover:underline">
                          <bdi>{name}</bdi>
                        </Link>
                      ) : (
                        <span className="block truncate font-semibold text-foreground"><bdi>{name}</bdi></span>
                      )}
                      <span className="block text-xs text-muted-foreground">{row.kind === 'channel' ? text.kindChannel : text.kindPerson}</span>
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy === key}
                      onClick={() => void onUnblock(row)}
                      aria-label={fillTemplate(lang, text.unblockLabel, { name })}
                      data-testid="blocked-channel-unblock"
                    >
                      {text.unblock}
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

export default BlockedChannelsSettings;
