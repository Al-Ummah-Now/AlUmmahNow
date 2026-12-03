"use client";

/**
 * Profile settings (/profile/edit): the profile header edited in place
 * (cover photo, profile photo, first/last/display name and bio, plus confirm
 * dialogs when removing images and queued uploads via usePhotoUploads) alongside
 * account preferences (timezone + read-only email) on a frosted Surfaces card.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from '@/components/common/AppLink';
import { ExternalLink } from 'lucide-react';
import type { Profile } from '@/interfaces';
import '@/theme/player-themes.css';
import { fetchProfile, removeProfileImage, updateCoverPhoto, updateProfile, updateProfilePhoto } from '@/lib/api/profiles-client';
import { primaryText, trimPair } from '@/lib/localized-input';
import { signedInDisplayName } from '@/lib/display-name';
import { getBrowserTimezone, COMMON_TIMEZONES, localizedTimezoneRegion, timezoneOptionLabel, getTimezoneDisplayName, isListedTimezone } from '@/utils/timezoneUtils';
import { ThemedSelectField } from '@/components/ui/ThemedSelectField';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { usePhotoUploads } from '@/hooks/usePhotoUploads';
import { useMultiAccount } from '@/hooks/useMultiAccount';
import { useAuth } from '@/components/AuthProvider/authContext';
import { useLanguage } from '@/hooks/useLanguage';
import { SignInPrompt } from '@/components/common/SignInPrompt';
import { ProfileHeader, type ProfileHeaderField } from '@/components/profile/ProfileHeader';
import { AccountSettingsHeader } from '@/components/settings/AccountSettingsHeader';
import { EditModeToggle } from '@/components/inlineEdit/EditModeToggle';
import { UnsavedChangesBar } from '@/components/inlineEdit/UnsavedChangesBar';
import { cn } from '@/lib/utils';
import { changedProfileFields, profileDraftFrom, type ProfileDraft } from './draft';

type EditLang = 'en' | 'ar';

const ProfileEditPage = () => {
  const params = useParams();
  const locale = (params?.locale as string) || 'en';
  const auth = useAuth();
  const { user: account, reloadProfile } = useMultiAccount();
  const { t, lang, dir } = useLanguage();
  const { confirm, dialog: confirmDialog } = useConfirm();

  const [profile, setProfile] = useState<Profile | null>(null);
  const [saved, setSaved] = useState<ProfileDraft | null>(null);
  const [draft, setDraft] = useState<ProfileDraft | null>(null);
  const [editMode, setEditMode] = useState(true);
  const [editLang, setEditLang] = useState<EditLang>(locale === 'ar' ? 'ar' : 'en');
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const loadedFor = useRef<string | null>(null);

  useEffect(() => {
    const userId = auth?.user?.id;
    if (!auth?.user || !userId || loadedFor.current === userId) return;
    let live = true;
    fetchProfile(auth.user, (loaded) => {
      if (!live) return;
      loadedFor.current = userId;
      setProfile(loaded);
      const d = profileDraftFrom(loaded, getBrowserTimezone());
      setSaved(d);
      setDraft(d);
    });
    return () => {
      live = false;
    };
  }, [auth?.user]);

  const photos = usePhotoUploads<'profilePhoto' | 'coverPhoto'>(async (type, file) => {
    setImageError(null);
    const updater = type === 'coverPhoto' ? updateCoverPhoto : updateProfilePhoto;
    let updatedProfile: Profile | undefined;
    // A photo picked before the profile has loaded still uploads: the upload only needs the session,
    // and the profile the API answers with replaces the one still loading.
    const ok = await updater(profile ?? ({ id: auth?.user?.id ?? '' } as Profile), file, (p) => {
      updatedProfile = p;
      setProfile(p);
    });
    if (!ok) {
      setImageError(t.inlineEdit.imageFailed);
      return;
    }
    if (type === 'profilePhoto') void reloadProfile();
    if (updatedProfile) {
      const next = profileDraftFrom(updatedProfile, draft?.timezone || getBrowserTimezone());
      setSaved((s) => (s ? { ...s } : next));
    }
  });

  const removePhoto = async (kind: 'avatar' | 'cover') => {
    if (!profile) return;
    const confirmed = await confirm({
      title: t.confirmDialog.removeImageTitle,
      description: t.confirmDialog.removeImageBody,
      confirmLabel: t.confirmDialog.remove,
      testId: 'profile-image-remove-dialog',
    });
    if (!confirmed) return;
    const slot = kind === 'avatar' ? 'profilePhoto' : 'coverPhoto';
    setImageError(null);
    await photos.run(slot, async () => {
      const ok = await removeProfileImage(kind, (p) => {
        setProfile(p);
      });
      if (!ok) setImageError(t.profile.saveFailed);
      else if (kind === 'avatar') void reloadProfile();
    });
  };

  const changed = useMemo(() => (saved && draft ? changedProfileFields(saved, draft) : []), [saved, draft]);

  const update = useCallback((patch: Partial<ProfileDraft>) => {
    setJustSaved(false);
    setSaveError(null);
    setDraft((d) => (d ? { ...d, ...patch } : d));
  }, []);

  const onHeaderChange = (field: ProfileHeaderField, value: string) => {
    const isAr = editLang === 'ar';
    if (field === 'firstName') update(isAr ? { firstNameAr: value } : { firstNameEn: value });
    else if (field === 'lastName') update(isAr ? { lastNameAr: value } : { lastNameEn: value });
    else if (field === 'displayName') update(isAr ? { displayNameAr: value } : { displayNameEn: value });
    else update(isAr ? { bioAr: value } : { bioEn: value });
  };

  const save = async () => {
    if (!profile || !draft || !saved || changed.length === 0) return;
    setSaving(true);
    setSaveError(null);
    const updatedProfile: Profile = {
      ...profile,
      firstName: primaryText({ en: draft.firstNameEn, ar: draft.firstNameAr }),
      firstNameLocalized: trimPair({ en: draft.firstNameEn, ar: draft.firstNameAr }),
      lastName: primaryText({ en: draft.lastNameEn, ar: draft.lastNameAr }),
      lastNameLocalized: trimPair({ en: draft.lastNameEn, ar: draft.lastNameAr }),
      displayName: primaryText({ en: draft.displayNameEn, ar: draft.displayNameAr }),
      displayNameLocalized: trimPair({ en: draft.displayNameEn, ar: draft.displayNameAr }),
      bio: primaryText({ en: draft.bioEn, ar: draft.bioAr }),
      bioLocalized: trimPair({ en: draft.bioEn, ar: draft.bioAr }),
      timezone: draft.timezone,
    };
    const ok = await updateProfile(updatedProfile, (savedProfile) => {
      setProfile(savedProfile);
      const next = profileDraftFrom(savedProfile, draft.timezone);
      setSaved(next);
      setDraft(next);
      setJustSaved(true);
    });
    if (ok) {
      void reloadProfile();
    } else {
      setSaveError(t.inlineEdit.saveFailed);
    }
    setSaving(false);
  };

  if (!auth?.user) {
    return (
      <SignInPrompt
        title={t.profile?.signInTitle || t.navigation.signIn}
        message={t.profile?.signInMessage || ''}
      />
    );
  }

  const isAr = editLang === 'ar';
  const loading = !profile || !draft || !saved;
  // While the profile loads, the session's name (as the account header and the menu show it), so the
  // letter avatar is the person's initial, not the email's
  const welcomeHeading = signedInDisplayName(profile, { displayName: account?.id === auth.user.id ? account.displayName : undefined, name: auth.user.name, email: auth.user.email }, lang);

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
        href={`/${locale}/profile`}
        className="inline-flex items-center gap-1.5 min-h-10 px-3 rounded-full text-sm font-medium text-muted-foreground hover:text-foreground"
        data-testid="view-profile-link"
      >
        <ExternalLink className="w-4 h-4 rtl:-scale-x-100" aria-hidden="true" />
        <span>{t.inlineEdit.viewProfile}</span>
      </Link>
      {imageError && (
        <p className="basis-full text-sm text-[var(--inline-edit-error)]" role="alert">
          {imageError}
        </p>
      )}
    </div>
  );

  return (
    <div className="min-h-screen bg-background flex flex-col" data-testid="profile-edit-page">
      {confirmDialog}
      <AccountSettingsHeader current="profile" />

      <main className="container mx-auto max-w-4xl px-4 py-6 md:py-8 flex-1 space-y-8">
        {/* The header (cover, photo and their Change buttons) renders as soon as the user is known,
            before the profile loads and before hydration; only the names and preferences wait. */}
        <ProfileHeader
          heading={welcomeHeading}
          coverUrl={photos.previews.coverPhoto ?? profile?.coverUrl}
          avatarUrl={photos.previews.profilePhoto ?? profile?.avatarUrl}
          editing={{
            active: editMode,
            pending: loading,
            pendingLabel: t.common.loading,
            firstName: (isAr ? draft?.firstNameAr : draft?.firstNameEn) ?? '',
            lastName: (isAr ? draft?.lastNameAr : draft?.lastNameEn) ?? '',
            displayName: (isAr ? draft?.displayNameAr : draft?.displayNameEn) ?? '',
            bio: (isAr ? draft?.bioAr : draft?.bioEn) ?? '',
            textDir: isAr ? 'rtl' : 'ltr',
            fieldSuffix: (locale === 'ar') !== isAr ? (isAr ? t.languages.arabic : t.languages.english) : undefined,
            onChange: onHeaderChange,
            onImage: (kind, file) => photos.start(kind === 'cover' ? 'coverPhoto' : 'profilePhoto', file),
            onRemoveImage: (kind) => void removePhoto(kind),
            uploading: { avatar: !!photos.uploading.profilePhoto, cover: !!photos.uploading.coverPhoto },
            dirty: {
              firstName: changed.includes(isAr ? 'firstNameAr' : 'firstNameEn'),
              lastName: changed.includes(isAr ? 'lastNameAr' : 'lastNameEn'),
              displayName: changed.includes(isAr ? 'displayNameAr' : 'displayNameEn'),
              bio: changed.includes(isAr ? 'bioAr' : 'bioEn'),
            },
            toolbar,
          }}
        />

        {!loading && (
          <section aria-labelledby="profile-preferences" className="c p-5 sm:p-6 space-y-5">
            <div>
              <h2 id="profile-preferences" className="text-lg font-semibold text-foreground">
                {t.inlineEdit.preferences}
              </h2>
              <p className="text-sm text-muted-foreground">{t.inlineEdit.preferencesHelp}</p>
            </div>

            <div className={cn(changed.includes('timezone') && 'ps-3 border-s-2 border-[var(--inline-edit-ring)]')}>
              <label htmlFor="profile-timezone" className="text-sm font-medium text-foreground mb-1.5 block">
                {t.profile?.timezone || 'Timezone'}
              </label>
              <ThemedSelectField
                id="profile-timezone"
                name="timezone"
                value={draft.timezone}
                onChange={(e) => update({ timezone: e.target.value })}
                className="block w-full min-h-11 px-3 rounded-lg border border-border bg-background text-foreground"
              >
                {draft.timezone && !isListedTimezone(draft.timezone) && (
                  <option value={draft.timezone}>{getTimezoneDisplayName(draft.timezone, locale)}</option>
                )}
                {Object.entries(COMMON_TIMEZONES).map(([region, timezones]) => (
                  <optgroup key={region} label={localizedTimezoneRegion(region, locale)}>
                    {timezones.map((tz) => (
                      <option key={tz.value} value={tz.value}>
                        {timezoneOptionLabel(tz, locale)}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </ThemedSelectField>
              <p className="mt-1.5 text-xs text-muted-foreground">
                {t.profile?.currentTimezone || 'Current timezone'}: {getTimezoneDisplayName(draft.timezone, locale)}
              </p>
            </div>

            <div>
              <p className="text-sm font-medium text-foreground mb-1">{t.profile.email}</p>
              <p className="text-foreground" dir="ltr">
                {profile?.email ?? auth.user.email}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">{t.profile.emailCannotBeChanged}</p>
            </div>
          </section>
        )}
      </main>

      <UnsavedChangesBar
        count={changed.length}
        onSave={save}
        onDiscard={() => setDraft(saved)}
        saving={saving}
        saved={justSaved}
        error={saveError}
        saveTestId="profile-save"
        savedAction={
          <Link
            href={`/${locale}/profile`}
            className="b b-secondary ms-auto inline-flex items-center min-h-11 px-4"
            data-testid="unsaved-changes-view"
          >
            {t.inlineEdit.viewProfile}
          </Link>
        }
      />
    </div>
  );
};

export default ProfileEditPage;
