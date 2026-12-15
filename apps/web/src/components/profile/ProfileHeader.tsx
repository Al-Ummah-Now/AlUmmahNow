'use client';

/**
 * Profile header: cover photo, profile photo and name heading, matching the
 * public profile page. With `editing` active, the cover and photo use the
 * queued crop/upload & confirm-remove flow (`EditableImage`) and first name,
 * last name, display name and bio are edited in place. Direction-aware.
 */

import React from 'react';
import { ImagePlus } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import { InlineEditField } from '@/components/inlineEdit/InlineEditField';
import { EditableImage } from '@/components/inlineEdit/EditableImage';
import { AvatarImage, CoverImage } from '@/components/media/ProfileImages';
import { cn } from '@/lib/utils';
import { avatarInitial } from '@/lib/avatar-initial';

const hasImage = (url?: string | null) => !!url?.trim();
/** The stock silhouette new profiles were created with (profile/create): shown as "no photo" */
const isStockAvatar = (url?: string | null) => !!url && /(^|\/)avatar\.png$/.test(url.trim());

export type ProfileHeaderField = 'firstName' | 'lastName' | 'displayName' | 'bio';

export interface ProfileHeaderEditing {
  active: boolean;
  firstName: string;
  lastName: string;
  displayName: string;
  bio: string;
  textDir?: 'ltr' | 'rtl';
  /** Language label added to field names when editing the other language */
  fieldSuffix?: string;
  onChange: (field: ProfileHeaderField, value: string) => void;
  onImage: (kind: 'avatar' | 'cover', file: File) => Promise<void> | void;
  onRemoveImage?: (kind: 'avatar' | 'cover') => void;
  uploading?: { avatar?: boolean; cover?: boolean };
  dirty?: Partial<Record<ProfileHeaderField, boolean>>;
  toolbar?: React.ReactNode;
  /**
   * The saved names aren't known yet (the profile is still loading): the cover, photo and their
   * Change buttons are shown and work, but the name fields and bio wait behind a status line.
   */
  pending?: boolean;
  /** The status line shown in place of the names while `pending` */
  pendingLabel?: string;
}

interface ProfileHeaderProps {
  heading: string;
  coverUrl?: string;
  avatarUrl?: string;
  editing?: ProfileHeaderEditing;
  /** Top corner action in view mode (e.g. "Edit" on the profile page) */
  action?: React.ReactNode;
  className?: string;
}

export function ProfileHeader({ heading, coverUrl, avatarUrl, editing, action, className }: ProfileHeaderProps) {
  const { t, dir } = useLanguage();
  const editMode = !!editing?.active;
  const label = (base: string) => (editing?.fieldSuffix ? `${base} (${editing.fieldSuffix})` : base);
  const nameClass = 'text-3xl font-bold text-foreground';
  const normalizedCover = hasImage(coverUrl) ? coverUrl : undefined;
  const normalizedAvatar = hasImage(avatarUrl) && !isStockAvatar(avatarUrl) ? avatarUrl : undefined;

  return (
    <section
      id="name"
      className={cn('section', className)}
      dir={dir}
      data-testid="profile-header"
      data-edit-mode={editing ? (editMode ? 'on' : 'off') : undefined}
    >
      <div className="relative">
        <EditableImage
          kind="cover"
          editable={editMode}
          label={normalizedCover ? t.inlineEdit.changeCover : t.inlineEdit.addBanner}
          changeLabel={t.channel.changeCover}
          uploadingLabel={t.inlineEdit.uploading}
          uploading={!!editing?.uploading?.cover}
          onUpload={(file) => editing?.onImage('cover', file)}
          onRemove={normalizedCover && editing?.onRemoveImage ? () => editing.onRemoveImage?.('cover') : undefined}
          removeLabel={t.channel.removeCover}
          removeTestId="profile-cover-upload-remove"
          dir={dir}
          inputId="coverPhotoInput"
          inputTestId="profile-cover-input"
          changeTestId="profile-cover-upload-change"
          className="cover-photo relative h-32 sm:h-48 bg-muted rounded-md overflow-hidden"
          testId="profile-cover-upload"
        >
          <CoverImage src={normalizedCover} alt={t.channel.currentCover} testId="profile-cover-image" />
          {!normalizedCover && editMode && (
            <div className="absolute inset-0 flex items-center justify-center text-muted-foreground pointer-events-none" aria-hidden="true">
              <ImagePlus className="w-8 h-8" />
            </div>
          )}
          {!editing && action && <div className="absolute top-4 end-4 z-[2]">{action}</div>}
        </EditableImage>

        {/* Fixed square: never squeezed by long names (PR 300) */}
        <EditableImage
          kind="avatar"
          editable={editMode}
          label={t.inlineEdit.changeProfilePhoto}
          changeLabel={t.channel.changeAvatar}
          uploading={!!editing?.uploading?.avatar}
          onUpload={(file) => editing?.onImage('avatar', file)}
          onRemove={normalizedAvatar && editing?.onRemoveImage ? () => editing.onRemoveImage?.('avatar') : undefined}
          removeLabel={t.channel.removeAvatar}
          removeTestId="profile-avatar-upload-remove"
          dir={dir}
          inputId="profilePhotoInput"
          inputTestId="profile-photo-input"
          changeTestId="profile-avatar-upload-change"
          className="profile-photo absolute bottom-[-24px] start-4 z-[3] w-24 h-24 aspect-square flex-shrink-0 rounded-full"
          testId="profile-avatar-upload"
        >
          <div className="relative w-full h-full rounded-full overflow-hidden bg-[var(--fanous-color-surface-raised)] border-4 border-[var(--fanous-color-surface)] shadow-lg">
            {normalizedAvatar ? (
              <AvatarImage src={normalizedAvatar} alt={t.channel.currentAvatar} testId="profile-avatar-image" />
            ) : (
              // No photo (or not loaded yet): the name's initial, like the account settings header. The
              // stock /avatar.png silhouette is dark grey with a see-through collar, so on dark themes
              // only the collar's "V" showed, a stray «٧»-like mark under the camera button.
              <span
                className="absolute inset-0 flex items-center justify-center text-3xl font-bold text-[var(--fanous-color-text-secondary)]"
                aria-hidden="true"
                data-testid="profile-avatar-initial"
              >
                {avatarInitial(heading)}
              </span>
            )}
          </div>
        </EditableImage>
      </div>

      {editing?.pending ? (
        <div className="mt-12 space-y-2">
          <p className="py-2 text-muted-foreground" role="status" data-testid="profile-header-loading">
            {editing.pendingLabel ?? t.common.loading}
          </p>
          {editing.toolbar && <div className="pt-2">{editing.toolbar}</div>}
        </div>
      ) : editing ? (
        <div className="mt-12 space-y-2">
          <div role="heading" aria-level={1} className="flex flex-wrap items-start gap-x-3 gap-y-1" data-testid="profile-heading">
            <InlineEditField
              as="span"
              value={editing.firstName}
              onCommit={(v) => editing.onChange('firstName', v.trim())}
              label={label(t.inlineEdit.firstName)}
              editable={editMode}
              maxLength={50}
              dir={editing.textDir}
              emptyText={label(t.inlineEdit.firstName)}
              className={nameClass}
              dirty={editing.dirty?.firstName}
              testId="profile-first-name"
              inputTestId="profile-first-name-input"
            />
            <InlineEditField
              as="span"
              value={editing.lastName}
              onCommit={(v) => editing.onChange('lastName', v.trim())}
              label={label(t.inlineEdit.lastName)}
              editable={editMode}
              maxLength={50}
              dir={editing.textDir}
              emptyText={label(t.inlineEdit.lastName)}
              className={nameClass}
              dirty={editing.dirty?.lastName}
              testId="profile-last-name"
              inputTestId="profile-last-name-input"
            />
            {!editMode && !editing.firstName && !editing.lastName && <span className={nameClass}>{heading}</span>}
          </div>
          <div className="flex items-baseline gap-2 text-muted-foreground">
            {editMode && <span className="text-sm shrink-0">{label(t.inlineEdit.displayName)}:</span>}
            <InlineEditField
              as="span"
              value={editing.displayName}
              onCommit={(v) => editing.onChange('displayName', v.trim())}
              label={label(t.inlineEdit.displayName)}
              editable={editMode}
              maxLength={100}
              dir={editing.textDir}
              emptyText={label(t.inlineEdit.displayName)}
              className="text-base font-medium"
              dirty={editing.dirty?.displayName}
              testId="profile-display-name"
              inputTestId="profile-display-name-input"
            />
          </div>
          <InlineEditField
            as="p"
            value={editing.bio}
            onCommit={(v) => editing.onChange('bio', v)}
            label={label(t.inlineEdit.bio)}
            editable={editMode}
            multiline
            maxLength={500}
            dir={editing.textDir}
            emptyText={t.inlineEdit.addBio}
            className="text-foreground/90 whitespace-pre-line max-w-prose"
            dirty={editing.dirty?.bio}
            testId="profile-bio"
            inputTestId="profile-bio-input"
          />
          {editing.toolbar && <div className="pt-2">{editing.toolbar}</div>}
        </div>
      ) : (
        <h1 data-testid="profile-heading" className={cn(nameClass, 'mt-12')}>
          {heading}
        </h1>
      )}
    </section>
  );
}

export default ProfileHeader;
