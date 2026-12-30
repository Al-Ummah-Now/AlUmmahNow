import { logger } from '@/lib/logger-client';

import React, { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { CHANNEL_DELETED_PARAM } from '@/components/channelManagement/DeleteChannelDialog';
import { Channel, fillTemplate } from '@al-ummah/shared-types';
import { useAuth } from '@/components/AuthProvider/authContext';
import { useChannels } from '@/hooks/useChannels';
import { mayCreateChannel, useCreatorAccess } from '@/hooks/useCreatorAccess';
import { useCreatorTermsPrompt } from '@/components/legal/useCreatorTermsPrompt';
import { useLanguage } from '@/hooks/useLanguage';
import { ChannelManagementSectionProps, CreateChannelFormData } from './types';
import { ChannelGrid } from './ChannelGrid';
import { CreateChannelDialog } from './CreateChannelDialog';
import { keepClear } from '@/lib/notices/keep-clear';

/**
 * ChannelManagementSection Component (LTR)
 * Main component for managing user channels
 * Features:
 * - Display user's channels in a responsive grid
 * - Create new channels via dialog
 * - Edit, delete, and view channels
 * - Loading and error states
 */
export const ChannelManagementSection: React.FC<ChannelManagementSectionProps> = ({
  className = '',
  initialChannels,
}) => {
  const router = useRouter();
  const { t, lang, dir } = useLanguage();
  const locale = lang;
  const { user } = useAuth();
  // Creating channels depends on the creator tier and bounded by the tier's channel limit
  const creatorAccess = useCreatorAccess();
  const canCreate = mayCreateChannel(creatorAccess);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [formKey, setFormKey] = useState(0);
  const termsTriggeredRef = React.useRef(false);
  // Accepting goes on with what was asked: opening the form, or creating the channel that was refused
  const terms = useCreatorTermsPrompt<'open' | CreateChannelFormData>(async (what) => {
    if (what === 'open') setDialogOpen(true);
    else await handleCreateChannel(what);
  });
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Get userId from auth - use user's first channel or empty string
  // The API will return user's channels based on the authenticated user
  const userId = user?.id || '';
  const channelId = userId;

  const {
    channels,
    isLoading,
    error,
    createChannel,
    refetch,
  } = useChannels({
    channelId,
    autoFetch: true,
    initialChannels,
    onTermsRequired: () => {
      termsTriggeredRef.current = true;
    },
  });

  // Show toast message
  const showToast = (message: string) => {
    setToastMessage(message);
    setTimeout(() => setToastMessage(null), 3000);
  };

  // Success notice after deleting a channel (DeleteChannelDialog redirects here)
  const searchParams = useSearchParams();
  const deletedNotice = searchParams?.get(CHANNEL_DELETED_PARAM);
  useEffect(() => {
    if (!deletedNotice) return;
    setToastMessage(t.channel.deleteSuccess);
    const timer = setTimeout(() => setToastMessage(null), 4000);
    return () => clearTimeout(timer);
  }, [deletedNotice, t.channel.deleteSuccess]);

  // Handle create channel
  const handleOpenCreate = () => {
    if (!terms.askFirst(creatorAccess, 'open')) setDialogOpen(true);
  };

  const handleCreateChannel = async (data: CreateChannelFormData): Promise<boolean> => {
    logger.debug('ChannelManagementSection: Creating channel with data:', data);
    termsTriggeredRef.current = false;
    terms.clear();

    const success = await createChannel({
      name: data.name,
      description: data.description,
    });

    if (success) {
      showToast(t.success.created);
      setDialogOpen(false);
      setFormKey((k) => k + 1);
      return true;
    }
    if (termsTriggeredRef.current) {
      terms.refused(data);
      // Keep CreateChannelDialog mounted with the user's draft while CreatorTermsDialog opens over it
      return false;
    }
    showToast(t.errors.genericError);
    return false;
  };

  // Handle edit channel
  const handleEditChannel = (channel: Channel) => {
    logger.debug('ChannelManagementSection: Edit channel:', channel);
    // Navigate to channel edit page
    router.push(`/${locale}/studio/${encodeURIComponent(channel.id)}/customisation/profile`);
  };

  // Called after DeleteChannelDialog deleted the channel: refresh the list
  const handleDeleteChannel = async (channelId: string) => {
    logger.debug('ChannelManagementSection: Channel deleted:', channelId);
    await refetch();
  };

  // Handle view channel
  const handleViewChannel = (channelId: string) => {
    logger.debug('ChannelManagementSection: View channel:', channelId);
    // Navigate to channel page
    router.push(`/${locale}/channels/${channelId}`);
  };

  // Hidden when off: no channels and creating one is off, so there is nothing to show (no empty state)
  if (!canCreate && channels.length === 0 && creatorAccess.status === 'ready' && !isLoading) return null;

  return (
    <section id="channels" className={`section mb-8 ${className}`} dir={dir}>
      {/* Section Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div>
          <h2 className="text-2xl font-semibold text-gray-800 dark:text-white">
            {t.channel.myChannels}
          </h2>
          <p className="text-gray-600 dark:text-gray-400 mt-1">
            {t.channel.manageChannels}
          </p>
        </div>
        {channels.length > 0 && canCreate && (
          <button
            onClick={handleOpenCreate}
            className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-medium transition-colors"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 4v16m8-8H4"
              />
            </svg>
            {t.channel.createChannel}
          </button>
        )}
      </div>

      {/* A pending deletion of their videos data has its own notice (ProfileGuard) */}
      {/* Channel limit reached is a plain fact; a tier without channels (Free) shows nothing (hidden when off) */}
      {!canCreate && creatorAccess.status === 'ready' && !creatorAccess.access.pendingDeletion && !!creatorAccess.access.tier && (creatorAccess.access.tier.unlimited || creatorAccess.access.tier.channels) && (
        <div className="mb-6">
          <p role="status" data-testid="channel-limit-reached" className="rounded-lg border border-border bg-card px-4 py-3 text-sm text-card-foreground">
            {fillTemplate(lang, t.creator.channelLimit, { max: creatorAccess.access.maxChannels ?? '' })}
          </p>
        </div>
      )}

      {/* Error Message */}
      {error && (
        <div className="mb-6 p-4 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg">
          <div className="flex items-center gap-2">
            <svg
              className="w-5 h-5 text-red-600 dark:text-red-400"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
              />
            </svg>
            <p className="text-red-600 dark:text-red-400">{error}</p>
          </div>
        </div>
      )}

      {/* Channel Grid */}
      <ChannelGrid
        channels={channels}
        onEdit={handleEditChannel}
        onDelete={handleDeleteChannel}
        onView={handleViewChannel}
        onCreate={canCreate ? handleOpenCreate : undefined}
        isLoading={isLoading}
        lang={locale}
      />

      {/* Keep CreateChannelDialog mounted so a focus refresh or 403 terms_required preserves typed form fields */}
      <CreateChannelDialog
        // A channel created after the Terms leaves an empty form for the next one
        key={formKey}
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open) terms.clear();
          setDialogOpen(open);
        }}
        onSubmit={handleCreateChannel}
        onEdit={terms.clear}
        isLoading={isLoading}
        lang={locale}
        notice={terms.needed && (
          <div role="alert" className="mb-4 flex flex-wrap items-center gap-2 text-sm text-[var(--fanous-color-error-text)]" data-testid="create-channel-terms">
            <span>{t.creator.termsRequired}</span>
            {terms.reviewLink('create-channel-review-terms')}
          </div>
        )}
      />
      {terms.dialog}

      {/* Toast Message */}
      {toastMessage && (
        <div ref={keepClear} className="fixed bottom-4 end-4 z-50 animate-in slide-in-from-bottom-5" role="status" data-testid="channel-toast">
          <div className="bg-gray-900 dark:bg-gray-800 text-white px-6 py-3 rounded-lg shadow-lg border border-gray-700">
            <p className="text-sm font-medium">{toastMessage}</p>
          </div>
        </div>
      )}
    </section>
  );
};
