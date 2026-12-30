'use client';

/**
 * Identity header for account-level settings (account, profile, public
 * profile, upload defaults, channel invitations, tier, billing, privacy):
 * shows the signed-in user above the one-row PriorityStrip settings tabs.
 * Channel settings are in Studio (`/studio/{channelId}`), not here.
 * Signed-out visitors (e.g. on privacy) see only the page.
 */

import React, { useEffect, useState } from 'react';
import { islamicTranslations } from '@/lib/brand';
import type { Profile } from '@/interfaces';
import Link from '@/components/common/AppLink';
import { fetchProfile } from '@/lib/api/profiles-client';
import { useProfileUpdates } from '@/hooks/useProfileUpdates';
import { signedInDisplayName } from '@/lib/display-name';
import { normalizeImageUrl } from '@/components/media/ProfileImages';
import { useMultiAccount } from '@/hooks/useMultiAccount';
import { useOptionalAuth } from '@/components/AuthProvider/authContext';
import { useFeatures } from '@/hooks/useFeatures';
import { useIslamic } from '@/lib/islamic/useIslamic';
import { useLanguage } from '@/hooks/useLanguage';
import { SettingsTabNav, type SettingsTabItem } from '@/components/settings/SettingsTabNav';
import { useViewerBlocksText } from '@/components/viewer-blocks/useViewerBlocksText';
import { avatarInitial } from '@/lib/avatar-initial';
import { publicProfileTranslations } from '@/lib/brand';

export type AccountSettingsSection =
  | 'account'
  | 'profile'
  | 'public-profile'
  | 'upload-defaults'
  | 'channel-invites'
  | 'tier'
  | 'billing'
  | 'privacy'
  | 'blocked-channels'
  | 'not-interested'
  | 'islamic';

export function useAccountSettingsTabs(): SettingsTabItem[] {
  const { t, lang } = useLanguage();
  const blockText = useViewerBlocksText();
  const { features } = useFeatures();
  const islamic = useIslamic();

  const items: Array<SettingsTabItem | false> = [
    { key: 'account', label: t.inlineEdit.account, href: `/${lang}/settings` },
    { key: 'profile', label: t.inlineEdit.profile, href: `/${lang}/profile/edit` },
    {
      key: 'public-profile',
      label: publicProfileTranslations(lang).settings.cardTitle,
      href: `/${lang}/settings/public-profile`,
    },
    features.upload && {
      key: 'upload-defaults',
      label: t.inlineEdit.uploadDefaults,
      href: `/${lang}/settings/upload-defaults`,
    },
    { key: 'channel-invites', label: t.channelRoles.invitationsTitle, href: `/${lang}/settings/channel-invites` },
    { key: 'tier', label: t.upgrade.settingsTier.title, href: `/${lang}/settings/tier` },
    features.billing && { key: 'billing', label: t.billing.settings.title, href: `/${lang}/settings/billing` },
    { key: 'privacy', label: t.inlineEdit.privacy, href: `/${lang}/settings/privacy` },
    { key: 'blocked-channels', label: blockText.settingsTitle, href: `/${lang}/settings/blocked-channels` },
    { key: 'not-interested', label: t.homeFeed.settingsTitle, href: `/${lang}/settings/not-interested` },
    islamic.available && { key: 'islamic', label: islamicTranslations(lang).settings.title, href: `/${lang}/settings/islamic` },
  ];

  return items.filter((item): item is SettingsTabItem => Boolean(item));
}

export function AccountSettingsTabs({ current }: { current: AccountSettingsSection }) {
  return <SettingsTabNav items={useAccountSettingsTabs()} current={current} testId="account-settings-nav" />;
}

/** The signed-in user's profile, for the localized name and photo (matching navigation) */
function useSignedInProfile(userId?: string, email?: string): Profile | null {
  const [profile, setProfile] = useState<Profile | null>(null);
  useEffect(() => {
    if (!userId) {
      setProfile(null);
      return;
    }
    let live = true;
    fetchProfile({ id: userId, email: email ?? '' } as Parameters<typeof fetchProfile>[0], (p: Profile) => {
      if (live) setProfile(p);
    }).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [userId, email]);
  useProfileUpdates(userId, setProfile);
  return profile;
}

export function AccountSettingsHeader({ current }: { current: AccountSettingsSection }) {
  const session = useMultiAccount();
  // Until the accounts are loaded, the person the server knows: the header is in the page's HTML and pushes nothing down later
  const { user: known } = useOptionalAuth();
  const user = session.user ?? (session.loading && known ? { ...known, avatarUrl: undefined } : null);
  const { t, lang, dir } = useLanguage();
  // The profile editor renders the full ProfileHeader itself: show tabs only there
  const profile = useSignedInProfile(current === 'profile' ? undefined : user?.id, user?.email);
  if (!user) return null;
  if (current === 'profile') return <AccountSettingsTabs current={current} />;

  const name = signedInDisplayName(profile, user, lang);
  const avatarUrl = normalizeImageUrl(profile?.avatarUrl || user.avatarUrl);

  return (
    <div data-testid="account-settings-header">
      <div className="bg-card border-b border-border" dir={dir}>
        <div className="container mx-auto px-4 py-5 flex items-start sm:items-center gap-4">
          <div className="relative w-14 h-14 md:w-16 md:h-16 aspect-square flex-shrink-0 rounded-full overflow-hidden bg-muted">
            {avatarUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={avatarUrl} alt="" className="w-full h-full object-cover" />
            ) : (
              <span className="w-full h-full flex items-center justify-center text-2xl font-bold text-muted-foreground" aria-hidden="true">
                {avatarInitial(name)}
              </span>
            )}
          </div>
          {/* Name and email wrap (up to two lines each) instead of cutting: a one-line truncate in an
              Arabic page cut a Latin name at its start ("...Sweep"). Each is isolated, so it reads in its
              own direction, and the full value is in the title. View profile sits beside them from sm up,
              and on its own row under them on phones, where beside them it squeezed them. */}
          <div className="min-w-0 flex-1 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:gap-4">
            <div className="min-w-0 w-full sm:w-auto sm:flex-1">
              <p
                className="text-lg md:text-xl font-bold text-foreground line-clamp-2 [overflow-wrap:anywhere]"
                title={name}
                data-testid="account-settings-name"
              >
                <bdi>{name}</bdi>
              </p>
              <p className="text-sm text-muted-foreground line-clamp-2 [overflow-wrap:anywhere]" title={user.email} data-testid="account-settings-email">
                <bdi dir="ltr">{user.email}</bdi>
              </p>
            </div>
            <Link
              href={`/${lang}/profile`}
              className="b b-secondary inline-flex shrink-0 items-center min-h-10 px-3 text-sm"
              data-testid="account-settings-view-profile"
            >
              {t.inlineEdit.viewProfile}
            </Link>
          </div>
        </div>
      </div>
      <AccountSettingsTabs current={current} />
    </div>
  );
}

export default AccountSettingsHeader;
