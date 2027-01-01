'use client';

/**
 * Channel header: banner, avatar, name, @handle, stats, description and the
 * subscribe button / share & report (visitors) or owner/manager actions.
 * Direction-aware (`dir` from the locale).
 *
 * Studio's Customisation → Profile renders the same header. `settings` hides subscribe, share,
 * report and owner actions; `editing` turns the banner, avatar, name, handle
 * (when allowed for this role) and description into in-place editors.
 */

import React, { useEffect, useState } from 'react';
import Image from 'next/image';
import { ExternalLink, ImagePlus, Loader2 } from 'lucide-react';
import { VerifiedBadge } from '@/components/VerifiedBadge';
import { type Channel, type ChannelRole } from '@al-ummah/shared-types';
import { useOptionalAuth } from '@/components/AuthProvider/authContext';
import { useMultiAccount } from '@/hooks/useMultiAccount';
import { useChannelSubscription } from '@/hooks/useChannelSubscription';
import { visitChannel } from '@/lib/subscriptions/visits';
import { cn } from '@/lib/utils';
import { logger } from '@/lib/logger-client';
import { getTranslations } from '@/lib/i18n';
import { getTextDirection } from '@/lib/i18n/utils';
import Link from '@/components/common/AppLink';
import { ChannelBellMenu, ChannelBellSpace } from '@/components/notifications/ChannelBellMenu';
import { ChannelOwnerActions } from '@/components/Channel/ChannelOwnerActions';
import { ShareLinkButton } from '@/components/share/ShareLinkButton';
import ReportContentButton from '@/components/moderation/ReportContentButton';
import { BlockChannelButton } from '@/components/viewer-blocks/BlockChannelButton';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { blockNames } from '@/lib/viewer-blocks/store';
import { formatHandle, HANDLE_MAX_LENGTH, channelPath } from '@/lib/channel-url';
import { channelOwnName } from '@/lib/channel-name';
import { avatarInitial } from '@/lib/avatar-initial';
import { loginRoutePath } from '@/lib/auth/silent-sign-in';
import { formatSubscribers, formatVideoCount } from '@/lib/format/videoMeta';
import { MetaSep } from '@/components/ui/MetaSep';
import { clip } from '@/lib/format/clip';
import { InlineEditField } from '@/components/inlineEdit/InlineEditField';
import { EditableImage } from '@/components/inlineEdit/EditableImage';
import { normalizeImageUrl } from '@/components/media/ProfileImages';
import { viewerBlocksTranslations } from '@/lib/brand';

/**
 * Secondary text on the header's hero gradient (the handle, the description): the theme's colour for
 * it, worked out to read at 4.5:1 on every colour the hero shows, the channel's own where its design
 * changes them (packages/theme-packages/src/hero.ts)
 */
const HERO_MUTED = 'text-[color:var(--fanous-hero-text-muted,var(--fanous-color-text-muted))]';

export type ChannelHeaderField = 'name' | 'description' | 'handle';

/** In-place editing controls for Studio's Customisation → Profile */
export interface ChannelHeaderEditing {
  /** Edit mode on: pencils and pickers are shown */
  active: boolean;
  /** Draft values shown in the header */
  name: string;
  description: string;
  handle: string;
  /** Direction of the language being edited (name/description) */
  textDir?: 'ltr' | 'rtl';
  /** Language label for the field names, e.g. "Channel name (Arabic)" */
  fieldSuffix?: string;
  /** Whether the edited name cannot be left empty (false when the other language holds a name) */
  nameRequired?: boolean;
  /** Whether the viewer's role allows editing the @handle (channel admins cannot) */
  handleEditable?: boolean;
  onChange: (field: ChannelHeaderField, value: string) => void;
  /** Live handle while typing (availability check) */
  onHandleDraft?: (value: string) => void;
  handleStatus?: React.ReactNode;
  handleInvalid?: boolean;
  avatarUrl?: string;
  coverUrl?: string;
  onImage: (kind: 'avatar' | 'cover', file: File) => Promise<void> | void;
  onRemoveImage?: (kind: 'avatar' | 'cover') => void;
  uploading?: { avatar?: boolean; cover?: boolean };
  dirty?: Partial<Record<ChannelHeaderField, boolean>>;
  /** Edit-mode switch, language picker, links */
  toolbar?: React.ReactNode;
}

interface ChannelHeaderProps {
  channel: Channel;
  locale: string;
  isOwner?: boolean;
  /** Whether the member subscribes, as the server read it; undefined when it does not know */
  initialSubscribed?: boolean;
  /** The member's role on the channel, as the server read it */
  initialRole?: ChannelRole;
  /** Viewer's channel role when opened in settings/management */
  role?: ChannelRole;
  /** Settings pages: no subscribe button, share/report, or owner actions */
  settings?: boolean;
  editing?: ChannelHeaderEditing;
  /** Level of the channel name heading: h2 inside a page that has its own h1 (Studio) */
  headingLevel?: 'h1' | 'h2';
  /** Shown under the details */
  children?: React.ReactNode;
}

export function ChannelHeader({
  channel,
  locale,
  isOwner = false,
  initialSubscribed,
  initialRole,
  role,
  settings = false,
  editing,
  headingLevel = 'h1',
  children,
}: ChannelHeaderProps) {
  const NameHeading = headingLevel;
  // While the session loads `user` is still null: treat that as "checking", not anonymous
  const { user, loading: authLoading } = useMultiAccount();
  // Whom the server drew the page for
  const { user: pageUser } = useOptionalAuth();
  // Server-side ownership plus a client fallback (e.g. right after switching accounts)
  const owner = isOwner || (!!user && user.id === channel.userId);
  // The role the server read holds while the same member's own list is on its way
  const firstRole = pageUser && (authLoading || user?.id === pageUser.id) ? initialRole : undefined;
  const manageRole: ChannelRole | undefined =
    role ?? (owner ? 'owner' : user?.channels?.find((c) => c.id === channel.id)?.role ?? firstRole);

  const t = getTranslations(locale as 'en' | 'ar');
  const dir = getTextDirection(locale) === 'rtl' ? 'rtl' : 'ltr';
  const isRTL = dir === 'rtl';
  const editMode = !!editing?.active;
  // The public page; Studio's header has its own rows
  const wholeWords = !settings && !editing;

  const ownName = channelOwnName(channel, locale);
  const handleLabel = formatHandle(channel.handle);
  const titleIsHandle = !editing && !ownName && !!handleLabel;
  const displayName = editing ? editing.name : ownName || handleLabel || t.channel.unnamed;
  const displayDescription = editing
    ? editing.description
    : channel.descriptionLocalized?.[locale] || channel.description;
  const handle = editing ? editing.handle : channel.handle || '';
  const coverUrl = normalizeImageUrl(editing ? editing.coverUrl : channel.coverUrl);
  const avatarUrl = normalizeImageUrl(editing ? editing.avatarUrl : channel.avatarUrl);
  // The letter of the name the header shows (in the page's language), never another language's
  const initial = editing ? avatarInitial(displayName, ownName, channel.handle) : avatarInitial(ownName, channel.handle);
  const label = (base: string) => (editing?.fieldSuffix ? `${base} (${editing.fieldSuffix})` : base);
  const handleCanEdit = editing?.handleEditable !== false;
  const nameRequired = editing?.nameRequired ?? editing?.textDir !== 'rtl';

  // A channel the viewer blocked: no Subscribe or bell (blocking ended the subscriptions), Unblock is on the page
  const blocked = useViewerBlocks().isChannelBlocked(channel.id);

  const {
    isSubscribed: subscribed,
    subscriberCount,
    isChecking: checkingSubscription,
    isUpdating: isLoading,
    error: subscriptionError,
    toggle,
  } = useChannelSubscription({
    channelId: channel.id,
    enabled: !!user && !owner && !settings && !editing && !blocked,
    initialSubscriberCount: channel.subscribersCount,
    initialSubscribed,
    viewerId: (user ?? pageUser)?.id,
  });
  const isSubscribed = subscribed && !!(user || (authLoading && pageUser));
  // A member the server could not answer for: Subscribe and the bell keep their widest place, so a late answer moves nothing
  const [widest] = useState(!!pageUser && initialSubscribed === undefined);

  // A subscribed channel's page was opened: its videos are no longer "new" in the member's lists
  const visitorId = isSubscribed && !checkingSubscription ? user?.id : undefined;
  useEffect(() => {
    if (visitorId) void visitChannel(visitorId, channel.id);
  }, [visitorId, channel.id]);

  const busy = authLoading || isLoading || checkingSubscription;
  const handleSubscribe = async () => {
    if (!user) {
      logger.warn('[ChannelHeader] Subscribe clicked but user not logged in');
      window.location.href = loginRoutePath(window.location.pathname, locale);
      return;
    }
    const ok = await toggle();
    logger.info('[ChannelHeader] Subscription toggle finished', { channelId: channel.id, ok, dir });
  };

  return (
    <div
      className="bg-card border-b border-border"
      data-testid="channel-header"
      data-edit-mode={editing ? (editMode ? 'on' : 'off') : undefined}
      dir={dir}
    >
      {/* Channel Cover/Banner */}
      {coverUrl ? (
        <EditableImage
          kind="cover"
          editable={editMode}
          label={t.inlineEdit.changeBanner}
          changeLabel={t.inlineEdit.changeBanner}
          uploadingLabel={t.inlineEdit.uploading}
          uploading={!!editing?.uploading?.cover}
          onUpload={(file) => editing?.onImage('cover', file)}
          onRemove={editing?.onRemoveImage ? () => editing.onRemoveImage?.('cover') : undefined}
          removeLabel={t.inlineEdit.removeBanner}
          removeTestId="channel-cover-upload-remove"
          dir={dir}
          inputId="coverPhotoInput"
          inputTestId="channel-banner-input"
          changeTestId="channel-cover-upload-change"
          className="channel-banner relative w-full h-32 sm:h-48 md:h-64 lg:h-80 bg-muted"
          testId="channel-cover-upload"
        >
          <Image
            src={coverUrl}
            alt={`${displayName || t.channel.unnamed} cover`}
            fill
            className="object-cover"
            priority
            unoptimized={coverUrl.startsWith('blob:')}
            data-testid="channel-cover-image"
          />
        </EditableImage>
      ) : (
        editMode && (
          <EditableImage
            kind="cover"
            editable
            label={t.inlineEdit.addBanner}
            uploadingLabel={t.inlineEdit.uploading}
            uploading={!!editing?.uploading?.cover}
            onUpload={(file) => editing?.onImage('cover', file)}
            dir={dir}
            inputId="coverPhotoInput"
            inputTestId="channel-banner-input"
            changeTestId="channel-cover-upload-change"
            className="relative w-full h-28 sm:h-40 bg-muted border-b border-dashed border-[var(--inline-edit-hint)]"
            testId="channel-cover-upload"
          >
            <div className="absolute inset-0 flex items-center justify-center text-muted-foreground" aria-hidden="true">
              <ImagePlus className="w-8 h-8" />
            </div>
          </EditableImage>
        )
      )}

      {/* Channel Info */}
      <div className="container mx-auto px-4 py-6">
        {/* Each part goes under the one before it only when the name's longest word has no room beside it: a word breaks only where it is wider than the page.
            Not the class `flex-wrap`: the themes colour all inside one here (the row of numbers) */}
        <div className={cn('flex gap-4 sm:gap-6 items-start', wholeWords && '[flex-wrap:wrap]')}>
          {/* Channel Avatar: fixed square, never squeezed by long names (#300) */}
          <EditableImage
            kind="avatar"
            editable={editMode}
            label={t.inlineEdit.changeChannelPicture}
            changeLabel={t.inlineEdit.changePicture}
            uploading={!!editing?.uploading?.avatar}
            onUpload={(file) => editing?.onImage('avatar', file)}
            onRemove={avatarUrl && editing?.onRemoveImage ? () => editing.onRemoveImage?.('avatar') : undefined}
            removeLabel={t.inlineEdit.removePicture}
            removeTestId="channel-avatar-upload-remove"
            dir={dir}
            inputId="avatarPhotoInput"
            inputTestId="channel-avatar-input"
            changeTestId="channel-avatar-upload-change"
            className="relative w-20 h-20 md:w-32 md:h-32 aspect-square rounded-full flex-shrink-0"
            testId="channel-avatar-upload"
          >
            <div
              className="relative w-full h-full rounded-full overflow-hidden bg-[var(--fanous-color-divider)] dark:bg-muted"
              data-testid="channel-header-avatar"
            >
              {avatarUrl ? (
                <Image
                  src={avatarUrl}
                  alt={`${displayName || t.channel.unnamed} avatar`}
                  fill
                  sizes="(min-width: 768px) 128px, 80px"
                  className="object-cover"
                  unoptimized={avatarUrl.startsWith('blob:')}
                  data-testid="channel-avatar-image"
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center text-3xl md:text-5xl font-bold text-[var(--fanous-color-text-secondary)]">
                  {initial}
                </div>
              )}
            </div>
          </EditableImage>

          {/* Channel Details */}
          <div className={cn(wholeWords ? 'min-w-[min(100%,10rem)] flex-[1_1_min-content] [&>:not(:first-child)]:w-0 [&>:not(:first-child)]:min-w-full' : 'min-w-0 flex-1', isRTL && 'text-right')}>
            <div
              className={cn(
                'flex gap-2 sm:gap-3 mb-2',
                settings && !editing
                  ? 'flex-col sm:flex-row sm:items-start sm:justify-between'
                  : 'items-start justify-between',
                wholeWords && '[flex-wrap:wrap]'
              )}
            >
              <div className={cn('flex items-center gap-2 min-w-0', wholeWords ? 'flex-[1_1_min-content] [flex-wrap:wrap]' : 'flex-1')}>
                {editing ? (
                  <InlineEditField
                    as={headingLevel}
                    value={editing.name}
                    onCommit={(v) => editing.onChange('name', v.trim())}
                    label={label(t.channel.channelName)}
                    editable={editMode}
                    required={nameRequired}
                    maxLength={100}
                    dir={editing.textDir}
                    emptyText={label(t.channel.channelName)}
                    className="text-2xl md:text-3xl font-bold text-foreground break-words"
                    dirty={editing.dirty?.name}
                    testId="channel-name"
                    inputTestId="channel-name-input"
                  />
                ) : (
                  // A long name wraps in balanced lines, never cut off: Subscribe keeps its size beside it
                  <NameHeading data-testid="channel-header-name" className={cn('min-w-0 text-2xl md:text-3xl font-bold text-foreground', settings ? 'break-words sm:truncate' : 'flex-[1_1_min-content] max-w-max break-words [text-wrap:balance]')}>
                    {titleIsHandle ? <span dir="ltr">{displayName}</span> : displayName}
                  </NameHeading>
                )}
                {channel.isVerified && <VerifiedBadge size="md" />}
              </div>

              {/* Subscribe Button (+ per-channel bell) — visitors only, and never on a channel they blocked */}
              {!owner && !manageRole && !settings && !editing && !blocked && (
                <div className="flex max-w-full [flex-wrap:wrap] items-center gap-2">
                  {user && isSubscribed && !isLoading ? <ChannelBellMenu channelId={channel.id} /> : (isSubscribed || widest) && <ChannelBellSpace />}
                  <button
                    onClick={handleSubscribe}
                    data-testid="channel-subscribe-button"
                    aria-pressed={isSubscribed}
                    disabled={busy}
                    aria-busy={busy}
                    className={cn(
                      'b px-4 py-1.5 text-sm font-semibold flex-shrink-0',
                      isSubscribed ? 'b-secondary' : 'b-primary',
                      busy && 'opacity-50 cursor-not-allowed'
                    )}
                  >
                    {/* The label keeps its width under the spinner: a wider "Loading" put the channel's name on a second line for a moment */}
                    <span className="relative inline-flex items-center justify-center">
                      <span className="grid">
                        <span className={cn('[grid-area:1/1]', busy && 'opacity-0')}>{isSubscribed ? t.channel.subscribed : t.channel.subscribe}</span>
                        {widest && <span className="invisible [grid-area:1/1]" aria-hidden="true">{isSubscribed ? t.channel.subscribe : t.channel.subscribed}</span>}
                      </span>
                      {busy && <Loader2 className="absolute h-4 w-4 animate-spin" aria-hidden="true" />}
                    </span>
                  </button>
                </div>
              )}

              {settings && !editing && (
                <Link
                  href={channelPath(locale, { id: channel.id, handle: channel.handle })}
                  className="b-ghost inline-flex items-center gap-1.5 min-h-11 px-3 -ms-3 sm:ms-0 rounded-full font-semibold text-sm self-start flex-shrink-0 transition-colors"
                  data-testid="view-channel-link"
                >
                  <ExternalLink className="w-4 h-4 rtl:-scale-x-100" aria-hidden="true" />
                  <span>{t.inlineEdit.viewChannel}</span>
                </Link>
              )}
            </div>

            {editing && handleCanEdit ? (
              // Spaced like the other fields (their outlines sit 4px outside each box), and ended at the
              // content padding; channel-handle-field keeps the tabs above it in view when it takes focus
              <div className="channel-handle-field mt-3 mb-2 pe-2">
                <InlineEditField
                  as="p"
                  value={editing.handle}
                  onCommit={(v) => editing.onChange('handle', v.replace(/^@+/, ''))}
                  onDraftChange={editing.onHandleDraft}
                  transform={(v) => v.replace(/\s/g, '')}
                  label={t.channel.handle}
                  editable={editMode}
                  dir="ltr"
                  prefix="@"
                  maxLength={HANDLE_MAX_LENGTH + 1}
                  placeholder={t.channel.handlePlaceholder}
                  emptyText={t.channel.handle}
                  status={editing.handleStatus}
                  invalid={editing.handleInvalid}
                  // A 30-character handle has no break points (underscores, dots): it wraps anywhere instead of running under the pencil
                  className={cn('text-sm font-medium [overflow-wrap:anywhere]', HERO_MUTED)}
                  dirty={editing.dirty?.handle}
                  testId="channel-handle"
                  inputTestId="channel-handle-input"
                />
              </div>
            ) : (
              handle && !titleIsHandle && (
                <p className={cn('text-sm font-medium mb-1 [overflow-wrap:anywhere]', HERO_MUTED)} dir="ltr" data-testid="channel-handle">
                  {formatHandle(handle)}
                </p>
              )
            )}

            <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground mb-3">
              {subscriberCount !== undefined && (
                <span data-testid="channel-subscriber-count">
                  {formatSubscribers(subscriberCount, locale === 'ar' ? 'ar' : 'en')}
                </span>
              )}
              {channel.videosCount !== undefined && channel.videosCount > 0 && (
                <>
                  {subscriberCount !== undefined && <MetaSep lang={locale} gap="0.5rem" />}
                  <span>{formatVideoCount(channel.videosCount, locale)}</span>
                </>
              )}
            </div>

            {/* Share & Report: short link + signed-in channel reporting (public view only) */}
            {!settings && !editing && (
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <ShareLinkButton
                  target={channel.handle ? { kind: 'handle', handle: channel.handle } : { kind: 'channel', id: channel.id }}
                  fallbackPath={channelPath(locale, { id: channel.id, handle: channel.handle })}
                  title={displayName}
                  className="px-3 py-1"
                  testId="channel-share"
                />
                {/* Until the session is known, Report and Block hold their places unseen: a second row of buttons moved the page */}
                {(user || (authLoading && pageUser)) && !owner && (
                  <span className={cn('inline-flex', authLoading && 'invisible')}>
                    <ReportContentButton contentType="channel" contentId={channel.id} contentTitle={displayName} />
                  </span>
                )}
                {/* Signed out too (kept on this device); never on a channel the viewer helps run */}
                {!owner && !manageRole && !blocked && (
                  <span className={cn('inline-flex', authLoading && 'invisible')}>
                    <BlockChannelButton channelId={channel.id} name={displayName} names={blockNames(channel.name, channel.nameLocalized)} label={viewerBlocksTranslations(locale).blockChannel} />
                  </span>
                )}
              </div>
            )}

            {subscriptionError && !settings && !editing && (
              <p className="text-sm text-[var(--inline-edit-error)] mb-2" role="alert">
                {subscriptionError === 'auth'
                  ? t.errors.loginRequired
                  : subscriptionError === 'channel'
                    ? t.errors.channelRequired
                    : t.errors.failedToUpdate}
                {subscriptionError === 'channel' && (
                  <>
                    {' '}
                    <Link href={`/${locale}/profile`} className="underline font-medium">
                      {t.navigation.createChannel}
                    </Link>
                  </>
                )}
              </p>
            )}

            {editing ? (
              <InlineEditField
                as="p"
                value={editing.description}
                onCommit={(v) => editing.onChange('description', v)}
                label={label(t.channel.channelDescription)}
                editable={editMode}
                multiline
                maxLength={500}
                dir={editing.textDir}
                emptyText={t.inlineEdit.addDescription}
                className={cn('text-sm whitespace-pre-line max-w-prose', HERO_MUTED, !editMode && 'line-clamp-2')}
                wrapperClassName="mb-4"
                dirty={editing.dirty?.description}
                testId="channel-description"
                inputTestId="channel-description-input"
              />
            ) : (
              displayDescription && (
                <p className={cn('own-dir text-sm mb-4 [text-wrap:pretty]', HERO_MUTED)} dir="auto" title={displayDescription} data-testid="channel-description">
                  {clip(displayDescription, 160)}
                </p>
              )
            )}

            {manageRole && !settings && !editing && (
              <ChannelOwnerActions
                channel={{
                  id: channel.id,
                  name: channel.name,
                  nameLocalized: channel.nameLocalized,
                  isMain: channel.isMain,
                }}
                role={manageRole}
                className="mt-2"
              />
            )}

            {editing?.toolbar && <div className="mt-2">{editing.toolbar}</div>}
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
