'use client';

/**
 * Customisation → Profile (spec §4.9): the channel header itself, edited in place.
 *
 * The header (banner, avatar, name, @handle when this role may change it,
 * description) and the About details (links, contact email, location) are the
 * public ones with edit mode on. Text and download-default changes are drafts
 * until "Save changes" in the sticky bar (one PUT /api/channels/:id); banner
 * and avatar go through the crop dialog and upload at once (queued per slot by
 * usePhotoUploads), and remove through the in-app confirm dialog. Name and
 * description can be filled in English, Arabic, or both.
 *
 * The page guard has checked channel.edit; the API checks every save again,
 * and refuses a handle change from an admin.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { can, type Channel, type ChannelRole } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { ChannelHeader, type ChannelHeaderField } from '@/components/Channel/ChannelHeader';
import { ChannelAboutInlineFields, canSubmitAboutFields } from '@/components/settings/ChannelAboutInlineFields';
import ChannelTranslationSettings from '@/components/settings/ChannelTranslationSettings';
import { HandleStatusText, normalizeHandle, useHandleAvailability } from '@/components/settings/useHandleAvailability';
import { channelDraftFrom, changedChannelFields, type ChannelDraft } from '@/components/settings/channelDraft';
import { EditModeToggle } from '@/components/inlineEdit/EditModeToggle';
import { UnsavedChangesBar } from '@/components/inlineEdit/UnsavedChangesBar';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { getChannelForOwner } from '@/lib/api/channels';
import { uploadFileDirect } from '@/lib/api/direct-upload';
import { updateChannelProfile } from '@/lib/api/channel-profile';
import { channelSaveError } from '@/lib/channels/save-error';
import { channelPath } from '@/lib/channel-url';
import { hasAnyLanguage, primaryText, trimPair } from '@/lib/localized-input';
import { useFeatures } from '@/hooks/useFeatures';
import { useMultiAccount } from '@/hooks/useMultiAccount';
import { useLanguage } from '@/hooks/useLanguage';
import { usePhotoUploads } from '@/hooks/usePhotoUploads';
import { logger } from '@/lib/logger-client';
import { cn } from '@/lib/utils';

type EditLang = 'en' | 'ar';
type ImageKind = 'avatar' | 'cover';
const fieldForImage = (kind: ImageKind): 'avatarUrl' | 'coverUrl' => (kind === 'avatar' ? 'avatarUrl' : 'coverUrl');

export function ProfileTab({ channelId, role }: { channelId: string; role: ChannelRole }) {
  const { t, dir, lang } = useLanguage();
  const text = t.studio.profile;
  const { confirm, dialog: confirmDialog } = useConfirm();
  // Session channels feed the navigation avatar; the Studio rail (channel switcher) is server-rendered,
  // so it is refreshed too. Both after every saved change
  const { reloadChannels } = useMultiAccount();
  const router = useRouter();
  const refreshChannels = useCallback(() => {
    void reloadChannels();
    router.refresh();
  }, [reloadChannels, router]);
  const handleLocked = !can(role, 'channel.handle');
  const { features } = useFeatures(channelId);
  const offlineDownloadsOn = !!features.offlineDownloads;

  const [channel, setChannel] = useState<Channel | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [saved, setSaved] = useState<ChannelDraft | null>(null);
  const [draft, setDraft] = useState<ChannelDraft | null>(null);
  const [editMode, setEditMode] = useState(true);
  const [editLang, setEditLang] = useState<EditLang>(lang === 'ar' ? 'ar' : 'en');
  const [handleTyping, setHandleTyping] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);

  // Loaded once per channel: later session refreshes must not overwrite drafts
  const loadedFor = useRef<string | null>(null);

  const load = useCallback(async () => {
    setState('loading');
    try {
      const data = await getChannelForOwner(channelId);
      if (!data) {
        setState('error');
        return;
      }
      const d = channelDraftFrom(data);
      loadedFor.current = channelId;
      setChannel(data);
      setSaved(d);
      setDraft(d);
      setState('ready');
    } catch (error) {
      logger.error('[Studio] Channel profile not loaded', { channelId, error });
      setState('error');
    }
  }, [channelId]);

  useEffect(() => {
    if (loadedFor.current === channelId) return;
    void load();
  }, [channelId, load]);

  // Queued photo uploads so re-picking while uploading always sends the last pick
  const photos = usePhotoUploads<ImageKind>(async (kind, file) => {
    setImageError(null);
    const key = fieldForImage(kind);
    try {
      // Straight from the browser: Cloudflare's WAF rule for CVE-2025-55183
      // blocks some image bodies sent through Server Actions (403)
      const updated = await uploadFileDirect<Channel>(`/api/channels/${channelId}/${kind}`, file, { channelId });
      if (!updated) throw new Error('upload returned nothing');
      const url = updated[key] || '';
      setSaved((s) => (s ? { ...s, [key]: url } : s));
      setDraft((d) => (d ? { ...d, [key]: url } : d));
      setChannel((c) => (c ? { ...c, [key]: url } : c));
      refreshChannels();
    } catch (error) {
      logger.error('[Studio] Channel image upload failed', { channelId, kind, error });
      setImageError(t.inlineEdit.imageFailed);
    }
  });

  const removePhoto = async (kind: ImageKind) => {
    const confirmed = await confirm({
      title: t.confirmDialog.removeImageTitle,
      description: t.confirmDialog.removeImageBody,
      confirmLabel: t.confirmDialog.remove,
      testId: 'channel-image-remove-dialog',
    });
    if (!confirmed) return;
    const key = fieldForImage(kind);
    setImageError(null);
    await photos.run(kind, async () => {
      try {
        const result = await updateChannelProfile(channelId, { [key]: '' });
        if (result.ok === false) throw new Error(result.error);
        setSaved((s) => (s ? { ...s, [key]: '' } : s));
        setDraft((d) => (d ? { ...d, [key]: '' } : d));
        setChannel((c) => (c ? { ...c, [key]: '' } : c));
        refreshChannels();
      } catch (error) {
        logger.error('[Studio] Channel image not removed', { channelId, kind, error });
        setImageError(t.channel.saveFailed);
      }
    });
  };

  // Availability follows what is typed in the open handle field, else the draft
  const handleToCheck = handleTyping ?? draft?.handle ?? '';
  const handleStatus = useHandleAvailability(handleToCheck, saved?.handle || undefined, channelId);

  const changed = useMemo(() => {
    if (!saved || !draft) return [];
    const list = changedChannelFields(saved, draft);
    return offlineDownloadsOn ? list : list.filter((f) => f !== 'defaultAllowDownloads');
  }, [saved, draft, offlineDownloadsOn]);

  const hasName = !!draft && hasAnyLanguage({ en: draft.nameEn, ar: draft.nameAr });
  const canSave = !!draft && hasName && canSubmitAboutFields(draft, handleLocked ? { state: 'idle' } : handleStatus);

  const update = useCallback((patch: Partial<ChannelDraft>) => {
    setJustSaved(false);
    setSaveError(null);
    setDraft((d) => (d ? { ...d, ...patch } : d));
  }, []);

  const onHeaderChange = (field: ChannelHeaderField, value: string) => {
    if (field === 'handle') {
      if (handleLocked) return;
      setHandleTyping(null);
      update({ handle: value });
    } else if (field === 'name') {
      update(editLang === 'ar' ? { nameAr: value } : { nameEn: value });
    } else {
      update(editLang === 'ar' ? { descriptionAr: value } : { descriptionEn: value });
    }
  };

  const save = async () => {
    if (!draft || !saved || !canSave) return;
    setSaving(true);
    setSaveError(null);
    const handle = normalizeHandle(draft.handle);
    try {
      const result = await updateChannelProfile(channelId, {
        // Plain field: English when filled, else Arabic (user content needs one language only)
        name: primaryText({ en: draft.nameEn, ar: draft.nameAr }) || channel?.name || '',
        nameLocalized: trimPair({ en: draft.nameEn, ar: draft.nameAr }),
        description: primaryText({ en: draft.descriptionEn, ar: draft.descriptionAr }),
        descriptionLocalized: { en: draft.descriptionEn || '', ar: draft.descriptionAr || '' },
        // Only a changed handle is sent (an empty field keeps the current one); admins never send one
        ...(!handleLocked && handle && handle !== saved.handle ? { handle } : {}),
        links: draft.links.filter((l) => l.title.trim() || l.url.trim()).map((l) => ({ title: l.title.trim(), url: l.url.trim() })),
        contactEmail: draft.contactEmail.trim(),
        location: draft.location.trim(),
        ...(offlineDownloadsOn && draft.defaultAllowDownloads !== saved.defaultAllowDownloads
          ? { defaultAllowDownloads: draft.defaultAllowDownloads }
          : {}),
      });

      if (result.ok === false) {
        logger.warn('[Studio] Channel profile save refused', { channelId, status: result.status, reason: result.reason });
        setSaveError(channelSaveError(result, t.channel, lang));
        return;
      }

      const next = channelDraftFrom(result.channel);
      setChannel((c) => (c ? { ...c, ...result.channel } : result.channel));
      setSaved(next);
      setDraft(next);
      setHandleTyping(null);
      setJustSaved(true);
      logger.info('[Studio] Channel profile saved', { channelId, fields: changed });
      refreshChannels();
    } catch (error) {
      logger.error('[Studio] Channel profile save failed', { channelId, error });
      setSaveError(t.inlineEdit.saveFailed);
    } finally {
      setSaving(false);
    }
  };

  const discard = () => {
    setDraft(saved);
    setHandleTyping(null);
    setSaveError(null);
  };

  if (state === 'loading') {
    return (
      <div role="status" aria-label={t.common.loading} className="max-w-5xl space-y-4" data-testid="studio-profile-loading">
        <div className="h-40 animate-pulse rounded-xl bg-muted motion-reduce:animate-none md:h-56" />
        <div className="h-24 max-w-3xl animate-pulse rounded-md bg-muted motion-reduce:animate-none" />
      </div>
    );
  }

  if (state === 'error' || !channel || !draft || !saved) {
    return (
      <div role="alert" className="max-w-4xl rounded-lg border border-destructive/40 bg-card p-4 text-card-foreground" data-testid="studio-profile-error">
        <p className="text-sm">{text.loadFailed}</p>
        <Button variant="outline" className="mt-3 min-h-11" onClick={() => void load()}>{t.common.retry}</Button>
      </div>
    );
  }

  const isAr = editLang === 'ar';
  const publicHref = channelPath(lang, { id: channelId, handle: saved.handle || undefined });
  const otherLanguageName = isAr ? draft.nameEn : draft.nameAr;

  const toolbar = (
    <div className="inline-edit-toolbar" dir={dir}>
      <EditModeToggle on={editMode} onChange={setEditMode} description={t.inlineEdit.editModeHelp} />
      <div role="radiogroup" aria-label={t.inlineEdit.editingLanguage} className="inline-flex rounded-full border border-border p-0.5">
        {(['en', 'ar'] as const).map((l) => (
          <button
            key={l}
            type="button"
            role="radio"
            aria-checked={editLang === l}
            onClick={() => setEditLang(l)}
            className={cn(
              'min-h-10 px-3 rounded-full text-sm font-medium',
              editLang === l ? 'bg-foreground text-background' : 'text-muted-foreground hover:text-foreground'
            )}
            lang={l}
            data-testid={`edit-language-${l}`}
          >
            {l === 'en' ? 'English' : 'العربية'}
          </button>
        ))}
      </div>
      <Link
        href={publicHref}
        className="inline-flex items-center gap-1.5 min-h-11 px-3 rounded-full text-sm font-medium text-muted-foreground hover:text-foreground"
        data-testid="view-channel-link"
      >
        <ExternalLink className="w-4 h-4 rtl:-scale-x-100" aria-hidden="true" />
        <span>{t.inlineEdit.viewChannel}</span>
      </Link>
      {imageError && (
        <p className="basis-full text-sm text-[var(--inline-edit-error)]" role="alert">
          {imageError}
        </p>
      )}
    </div>
  );

  return (
    <section aria-label={text.heading} className="max-w-5xl" data-testid="studio-profile" data-edit-mode={editMode ? 'on' : 'off'}>
      {confirmDialog}
      <p className="text-sm text-muted-foreground">{text.intro}</p>

      {/* The public channel header in edit mode; the Studio page has the h1, so the name is an h2 */}
      <div className="mt-4 overflow-hidden rounded-xl border border-border *:border-b-0" data-testid="studio-profile-header">
        <ChannelHeader
          channel={channel}
          locale={lang}
          role={role}
          settings
          headingLevel="h2"
          editing={{
            active: editMode,
            name: isAr ? draft.nameAr : draft.nameEn,
            description: isAr ? draft.descriptionAr : draft.descriptionEn,
            handle: draft.handle,
            textDir: isAr ? 'rtl' : 'ltr',
            fieldSuffix: (lang === 'ar') !== isAr ? (isAr ? t.languages.arabic : t.languages.english) : undefined,
            nameRequired: otherLanguageName.trim() === '',
            handleEditable: !handleLocked,
            onChange: onHeaderChange,
            onHandleDraft: handleLocked ? undefined : setHandleTyping,
            handleStatus: handleLocked ? undefined : <HandleStatusText status={handleStatus} handle={handleToCheck} />,
            handleInvalid: !handleLocked && handleStatus.state === 'unavailable',
            avatarUrl: photos.previews.avatar ?? draft.avatarUrl,
            coverUrl: photos.previews.cover ?? draft.coverUrl,
            onImage: (kind, file) => photos.start(kind, file),
            onRemoveImage: (kind) => void removePhoto(kind),
            uploading: { avatar: !!photos.uploading.avatar, cover: !!photos.uploading.cover },
            dirty: {
              name: changed.includes(isAr ? 'nameAr' : 'nameEn'),
              description: changed.includes(isAr ? 'descriptionAr' : 'descriptionEn'),
              handle: changed.includes('handle'),
            },
            toolbar,
          }}
        />
      </div>

      {/* Bottom padding: the last field scrolls clear of the sticky unsaved-changes bar */}
      <div className="mt-8 max-w-3xl space-y-8 pb-24">
        <ChannelAboutInlineFields
          value={draft}
          onChange={update}
          editable={editMode}
          dirty={{
            links: changed.includes('links'),
            contactEmail: changed.includes('contactEmail'),
            location: changed.includes('location'),
          }}
        />

        {/* Channel default for offline downloads (hidden while the offlineDownloads switch is off) */}
        {offlineDownloadsOn && (
          <div
            data-testid="channel-edit-downloads"
            className={cn('c p-4 sm:p-5', changed.includes('defaultAllowDownloads') && 'border-s-4 border-s-[var(--inline-edit-ring)]')}
          >
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.defaultAllowDownloads}
                onChange={(e) => update({ defaultAllowDownloads: e.target.checked })}
                data-testid="channel-edit-default-allow-downloads"
                className="mt-1 h-4 w-4 rounded border-border text-primary focus:ring-2 focus:ring-primary"
              />
              <span>
                <span className="block text-sm font-medium text-foreground">{t.channel.defaultAllowDownloads}</span>
                <span className="block text-xs text-muted-foreground mt-0.5">{t.channel.defaultAllowDownloadsHelp}</span>
              </span>
            </label>
          </div>
        )}

        {/* Quran translation in translated captions, and machine-translated titles for viewers */}
        <ChannelTranslationSettings channelId={channelId} />
      </div>

      <UnsavedChangesBar
        count={changed.length}
        onSave={save}
        onDiscard={discard}
        saving={saving}
        canSave={canSave}
        saved={justSaved}
        error={saveError}
        saveTestId="channel-edit-save"
        fill
        savedAction={
          <Link href={publicHref} className="b b-secondary ms-auto inline-flex items-center min-h-11 px-4" data-testid="unsaved-changes-view">
            {t.inlineEdit.viewChannel}
          </Link>
        }
      />
    </section>
  );
}
