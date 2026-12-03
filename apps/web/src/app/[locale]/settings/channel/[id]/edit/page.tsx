"use client";

/**
 * Customize channel: the channel page itself, edited in place.
 *
 * The header (banner, avatar, name, @handle when unlocked, description) and the
 * About details are the public ones with edit mode on. Text and download default
 * changes are drafts until "Save changes" in the sticky bar (one
 * PUT /api/channels/:id); banner and avatar upload immediately (queued per slot
 * via usePhotoUploads) and remove through the in-app confirm dialog.
 * Name and description can be filled in English, Arabic, or both.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from '@/components/common/AppLink';
import { ExternalLink } from 'lucide-react';
import type { Channel } from '@al-ummah/shared-types';
import { can } from '@al-ummah/shared-types';
import { getChannelForOwner } from '@/lib/api/channels';
import { uploadFileDirect } from '@/lib/api/direct-upload';
import { updateChannelProfile } from '@/lib/api/channel-profile';
import { ChannelHeader, type ChannelHeaderField } from '@/components/Channel/ChannelHeader';
import { ChannelSettingsTabs } from '@/components/settings/ChannelSettingsShell';
import { ChannelAboutInlineFields, canSubmitAboutFields } from '@/components/settings/ChannelAboutInlineFields';
import ChannelTranslationSettings from '@/components/settings/ChannelTranslationSettings';
import { HandleStatusText, normalizeHandle, useHandleAvailability } from '@/components/settings/useHandleAvailability';
import { EditModeToggle } from '@/components/inlineEdit/EditModeToggle';
import { UnsavedChangesBar } from '@/components/inlineEdit/UnsavedChangesBar';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { channelSaveError } from '@/lib/channels/save-error';
import { channelPath } from '@/lib/channel-url';
import { hasAnyLanguage, primaryText, trimPair } from '@/lib/localized-input';
import { useFeatures } from '@/hooks/useFeatures';
import { usePhotoUploads } from '@/hooks/usePhotoUploads';
import { useMultiAccount } from '@/hooks/useMultiAccount';
import { useLanguage } from '@/hooks/useLanguage';
import { logger } from '@/lib/logger-client';
import { cn } from '@/lib/utils';
import { channelDraftFrom, changedChannelFields, type ChannelDraft } from './draft';

type EditLang = 'en' | 'ar';
const fieldForImage = (kind: 'avatar' | 'cover'): 'avatarUrl' | 'coverUrl' => (kind === 'avatar' ? 'avatarUrl' : 'coverUrl');

function ChannelEditPage() {
  const { t, dir, lang } = useLanguage();
  const params = useParams();
  const locale = params.locale as string;
  const channelId = params.id as string;

  // Session channels feed the navigation avatar; refresh them after changes
  const { user, reloadChannels } = useMultiAccount();
  const myRole = user?.channels?.find((c) => c.id === channelId)?.role;
  const handleLocked = !!myRole && !can(myRole, 'channel.handle');
  const { features } = useFeatures(channelId);
  const offlineDownloadsOn = features.offlineDownloads;
  const canMove = myRole === 'owner' && features.channelMove;

  const { confirm, dialog: confirmDialog } = useConfirm();

  const [channel, setChannel] = useState<Channel | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [saved, setSaved] = useState<ChannelDraft | null>(null);
  const [draft, setDraft] = useState<ChannelDraft | null>(null);
  const [editMode, setEditMode] = useState(true);
  const [editLang, setEditLang] = useState<EditLang>(locale === 'ar' ? 'ar' : 'en');
  const [handleTyping, setHandleTyping] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);

  // Loaded once per channel: later session refreshes must not overwrite drafts
  const initializedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!channelId || initializedFor.current === channelId) return;
    (async () => {
      setIsLoading(true);
      try {
        const data = await getChannelForOwner(channelId);
        if (data && initializedFor.current !== channelId) {
          initializedFor.current = channelId;
          const d = channelDraftFrom(data);
          setChannel(data);
          setSaved(d);
          setDraft(d);
        }
      } catch (error) {
        logger.error('[ChannelEditPage] Error fetching channel', { error, channelId });
        setLoadError(true);
      } finally {
        setIsLoading(false);
      }
    })();
  }, [channelId]);

  // Queued photo uploads so re-picking while uploading always sends the last pick
  const photos = usePhotoUploads<'avatar' | 'cover'>(async (kind, file) => {
    if (!channelId) return;
    setImageError(null);
    const key = fieldForImage(kind);
    try {
      // Straight from the browser: Cloudflare's WAF rule for CVE-2025-55183
      // blocks some image bodies sent through Server Actions (403)
      const updated = await uploadFileDirect<Channel>(`/api/channels/${channelId}/${kind}`, file, { channelId });
      if (!updated) throw new Error('Upload failed');
      const url = (kind === 'avatar' ? updated.avatarUrl : updated.coverUrl) || '';
      setSaved((s) => (s ? { ...s, [key]: url } : s));
      setDraft((d) => (d ? { ...d, [key]: url } : d));
      setChannel((c) => (c ? { ...c, [key]: url } : c));
      void reloadChannels();
    } catch (error) {
      logger.error('[ChannelEditPage] Image upload failed', { error, kind, channelId });
      setImageError(t.inlineEdit.imageFailed);
    }
  });

  const removePhoto = async (kind: 'avatar' | 'cover') => {
    if (!channelId) return;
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
        void reloadChannels();
      } catch (error) {
        logger.error('[ChannelEditPage] Error removing channel image', { error, kind, channelId });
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
  const canSave =
    !!draft &&
    hasName &&
    canSubmitAboutFields(draft, handleLocked ? { state: 'idle' } : handleStatus);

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
        descriptionLocalized: {
          en: draft.descriptionEn || '',
          ar: draft.descriptionAr || '',
        },
        // Only send the handle when allowed and changed (an empty field keeps the current one)
        ...(!handleLocked && handle && handle !== saved.handle ? { handle } : {}),
        links: draft.links.filter((l) => l.title.trim() || l.url.trim()).map((l) => ({ title: l.title.trim(), url: l.url.trim() })),
        contactEmail: draft.contactEmail.trim(),
        location: draft.location.trim(),
        ...(offlineDownloadsOn && draft.defaultAllowDownloads !== saved.defaultAllowDownloads
          ? { defaultAllowDownloads: draft.defaultAllowDownloads }
          : {}),
      });

      if (result.ok === false) {
        logger.warn('[ChannelEditPage] Channel update rejected', { channelId, status: result.status, reason: result.reason });
        setSaveError(channelSaveError(result, t.channel, lang));
        return;
      }

      const next = channelDraftFrom(result.channel);
      setChannel((c) => (c ? { ...c, ...result.channel } : result.channel));
      setSaved(next);
      setDraft(next);
      setJustSaved(true);
      logger.info('[ChannelEditPage] Channel saved', { channelId, fields: changed });
      void reloadChannels();
    } catch (error) {
      logger.error('[ChannelEditPage] Error updating channel', { error, channelId });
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

  if (!channelId || isLoading) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]" role="status">
        <p className="text-muted-foreground">{t.common.loading}</p>
      </div>
    );
  }

  if (!channel || !draft || !saved) {
    return (
      <div className="flex items-center justify-center min-h-[60vh] px-4">
        <div className="text-center">
          <h1 className="text-2xl font-semibold text-foreground mb-2">{loadError ? t.errors.genericError : t.errors.notFound}</h1>
          <p className="text-muted-foreground mb-6">{t.channel.channelNotFoundMessage}</p>
          <Link href={`/${locale}/channels`} className="underline">
            {t.common.backTo?.replace('{page}', t.channel.channels) || `${t.common.back} ${t.channel.channels}`}
          </Link>
        </div>
      </div>
    );
  }

  const isAr = editLang === 'ar';
  const publicHref = channelPath(locale, { id: channelId, handle: saved.handle || undefined });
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
    <div className="min-h-screen bg-background flex flex-col" data-testid="channel-customize">
      {confirmDialog}
      <ChannelHeader
        channel={channel}
        locale={locale}
        role={myRole}
        settings
        editing={{
          active: editMode,
          name: isAr ? draft.nameAr : draft.nameEn,
          description: isAr ? draft.descriptionAr : draft.descriptionEn,
          handle: draft.handle,
          textDir: isAr ? 'rtl' : 'ltr',
          fieldSuffix: (locale === 'ar') !== isAr ? (isAr ? t.languages.arabic : t.languages.english) : undefined,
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
      <ChannelSettingsTabs channelId={channelId} current="edit" role={myRole ?? 'owner'} canMove={canMove} />

      <main className="container mx-auto px-4 py-8 flex-1" data-edit-mode={editMode ? 'on' : 'off'}>
        <div className="max-w-3xl space-y-8">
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

          {/* Channel default offline downloads setting (hidden when offlineDownloads switch is off) */}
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

          <ChannelTranslationSettings channelId={channelId} />
        </div>
      </main>

      <UnsavedChangesBar
        count={changed.length}
        onSave={save}
        onDiscard={discard}
        saving={saving}
        canSave={canSave}
        saved={justSaved}
        error={saveError}
        saveTestId="channel-edit-save"
        savedAction={
          <Link
            href={publicHref}
            className="b b-secondary ms-auto inline-flex items-center min-h-11 px-4"
            data-testid="unsaved-changes-view"
          >
            {t.inlineEdit.viewChannel}
          </Link>
        }
      />
    </div>
  );
}

export default ChannelEditPage;
