'use client';

import { Button } from '@/components/ui/button';
import { useLanguage } from '@/hooks/useLanguage';
import type { Channel } from '@al-ummah/shared-types';

const boxClass =
  'mx-auto my-3 max-w-5xl rounded-lg border border-destructive border-s-4 bg-card px-4 py-3 text-card-foreground shadow-sm';

/** Shown to a signed-in user an admin banned on the videos platform. */
export function VideosBannedNotice({ reason }: { reason: string | null }) {
  const { t } = useLanguage();
  return (
    <div role="alert" data-testid="videos-banned-notice" className={boxClass}>
      <p className="font-semibold">{t.profile.videosBannedTitle}</p>
      <p className="mt-1 text-sm">{t.profile.videosBannedBody}</p>
      {reason && <p className="mt-1 text-sm">{t.profile.videosBannedReason.replace('{reason}', reason)}</p>}
    </div>
  );
}

/**
 * Shown to a signed-in user while an admin deletion of their videos data is
 * pending (30 days, #701): they can sign in and watch, but every change is
 * refused (api-videos 403 `videos_account_pending_deletion`). One notice for
 * the whole site (ProfileGuard) and, with `page`, in place of the upload page.
 */
export function VideosPendingDeletionNotice({ page = false }: { page?: boolean }) {
  const { t, lang } = useLanguage();
  if (!page) {
    return (
      <div role="alert" data-testid="videos-pending-deletion-notice" className={boxClass}>
        <p className="font-semibold">{t.profile.videosPendingDeletionTitle}</p>
        <p className="mt-1 text-sm">{t.profile.videosPendingDeletionBody}</p>
      </div>
    );
  }
  return (
    <div role="alert" data-testid="videos-pending-deletion-page" className="mx-auto w-full max-w-2xl rounded-lg border border-destructive border-s-4 bg-card p-8 text-center text-card-foreground shadow-sm md:p-12">
      <h1 className="mb-4 text-2xl font-bold md:text-3xl">{t.profile.videosPendingDeletionTitle}</h1>
      <p className="mb-8 text-base text-muted-foreground md:text-lg">{t.profile.videosPendingDeletionBody}</p>
      <a href={`/${lang}`} className="inline-flex items-center justify-center rounded-lg bg-primary px-6 py-3 font-medium text-primary-foreground hover:opacity-90">
        {t.upload.goHome}
      </a>
    </div>
  );
}

/** Shown to the owner of each channel an admin suspended (their own channels only reach them). */
export function SuspendedChannelNotice({ channels }: { channels: Channel[] }) {
  const { t, lang } = useLanguage();
  const suspended = channels.filter((ch) => ch.isSuspended);
  if (suspended.length === 0) return null;
  return (
    <>
      {suspended.map((ch) => (
        <div key={ch.id} role="status" data-testid="channel-suspended-notice" data-channel-id={ch.id} className={boxClass}>
          <p className="font-semibold">
            {t.profile.channelSuspendedTitle.replace('{name}', ch.nameLocalized?.[lang] || ch.name)}
          </p>
          <p className="mt-1 text-sm">{t.profile.channelSuspendedBody}</p>
          {ch.suspension?.reason && (
            <p className="mt-1 text-sm">{t.profile.channelSuspendedReason.replace('{reason}', ch.suspension.reason)}</p>
          )}
        </div>
      ))}
    </>
  );
}

interface LostIdentityNoticeProps {
  lostChannel: { id: string; name: string; nameLocalized?: Record<string, string> } | null;
  lostAccount: { name: string } | null;
  /** The account in use now */
  currentAccount: string;
  onDismissChannel: () => void;
  onDismissAccount?: () => void;
}

/**
 * The person no longer acts as who they chose, because their access ended: says so, and as whom they
 * act now. It stays until they answer, or choose another channel or account.
 */
export function LostIdentityNotice({ lostChannel, lostAccount, currentAccount, onDismissChannel, onDismissAccount }: LostIdentityNoticeProps) {
  const { t, lang } = useLanguage();
  if (!lostChannel && !lostAccount) return null;
  const channelName = lostChannel ? lostChannel.nameLocalized?.[lang] || lostChannel.name : '';
  return (
    <>
      {lostAccount && (
        <div role="alert" data-testid="lost-account-notice" className={boxClass}>
          <p className="font-semibold [overflow-wrap:anywhere]">{t.profile.lostAccountTitle.replace('{name}', () => lostAccount.name)}</p>
          <p className="mt-1 text-sm [overflow-wrap:anywhere]">{t.profile.lostAccountBody.replace('{current}', () => currentAccount)}</p>
          <Button variant="outline" className="mt-3 min-h-11" onClick={onDismissAccount} data-testid="lost-account-ok">{t.profile.lostIdentityOk}</Button>
        </div>
      )}
      {lostChannel && (
        <div role="alert" data-testid="lost-channel-notice" data-channel-id={lostChannel.id} className={boxClass}>
          <p className="font-semibold [overflow-wrap:anywhere]">
            {channelName ? t.profile.lostChannelTitle.replace('{name}', () => channelName) : t.profile.lostChannelTitleUnnamed}
          </p>
          <p className="mt-1 text-sm">{t.profile.lostChannelBody}</p>
          <Button variant="outline" className="mt-3 min-h-11" onClick={onDismissChannel} data-testid="lost-channel-ok">{t.profile.lostIdentityOk}</Button>
        </div>
      )}
    </>
  );
}
