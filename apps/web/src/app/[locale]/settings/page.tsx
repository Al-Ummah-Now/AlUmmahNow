/**
 * Settings Index Page
 *
 * The signed-in user's own settings (account, profile, public profile,
 * upload defaults, channel invitations, tier, billing, privacy, contact,
 * and notifications). Channel settings are not part of it: they are in
 * Studio (/studio/{channelId}/settings).
 */

'use client';

import { useLanguage } from '@/hooks/useLanguage';
import { useAuth } from '@/components/AuthProvider/authContext';
import { useFeatures } from '@/hooks/useFeatures';
import { SignInPrompt } from '@/components/common/SignInPrompt';
import Link from '@/components/common/AppLink';
import { ACCOUNT_MENU_PATHS } from '@/lib/navigation/destinations';
import { InviteWelcome } from '@/components/onboarding/InviteWelcome';
import { NotificationSettingsPanel } from '@/components/notifications/NotificationSettingsPanel';
import { useViewerBlocksText } from '@/components/viewer-blocks/useViewerBlocksText';
import {
  Settings,
  Video,
  User,
  ChevronRight,
  Shield,
  Mail,
  Users,
  BadgeCheck,
  CreditCard,
  AtSign,
  ArrowRightLeft,
  Ban,
  EyeOff,
  MoonStar,
} from 'lucide-react';
import { publicProfileTranslations } from '@/lib/brand';
import { islamicTranslations } from '@/lib/brand';
import { useIslamic } from '@/lib/islamic/useIslamic';

export default function SettingsPage() {
  const { t, lang } = useLanguage();
  const blockText = useViewerBlocksText();
  const { user } = useAuth();
  const { features } = useFeatures();
  const islamic = useIslamic();

  if (!user) {
    return (
      <SignInPrompt
        title={t.settings?.signInTitle || t.navigation.signIn}
        message={t.settings?.signInMessage || ''}
      />
    );
  }

  // Hidden when off: Upload Defaults only for accounts that can upload
  const settingsSections = [
    features.upload && {
      title: t.settings?.uploadDefaults || 'Upload defaults',
      description: t.settings?.uploadDefaultsDesc || 'Manage video upload templates and default settings',
      icon: Video,
      href: `/${lang}/settings/upload-defaults`,
    },
    {
      title: t.settings?.profileSettings || 'Profile settings',
      description: t.settings?.profileSettingsDesc || 'Update your profile information and preferences',
      icon: User,
      href: `/${lang}/profile/edit`,
    },
    {
      title: publicProfileTranslations(lang).settings.cardTitle,
      description: publicProfileTranslations(lang).settings.cardDescription,
      icon: AtSign,
      href: `/${lang}/settings/public-profile`,
    },
    {
      title: t.privacy.settingsTitle,
      description: t.privacy.settingsDescription,
      icon: Shield,
      href: `/${lang}/settings/privacy`,
    },
    {
      title: blockText.settingsTitle,
      description: blockText.settingsDescription,
      icon: Ban,
      href: `/${lang}/settings/blocked-channels`,
    },
    {
      title: t.homeFeed.settingsTitle,
      description: t.homeFeed.settingsDescription,
      icon: EyeOff,
      href: `/${lang}/settings/not-interested`,
    },
    {
      title: t.channelRoles.invitationsTitle,
      description: t.channelRoles.invitationsDescription,
      icon: Users,
      href: `/${lang}${ACCOUNT_MENU_PATHS.channelInvites}`,
    },
    // Hidden when off: channel offers only while the channelMove switch is on
    features.channelMove && {
      title: t.channelMoves.offers.title,
      description: t.channelMoves.offers.description,
      icon: ArrowRightLeft,
      href: `/${lang}/channel-moves`,
    },
    {
      title: t.upgrade.settingsTier.title,
      description: t.upgrade.settingsTier.description,
      icon: BadgeCheck,
      href: `/${lang}/settings/tier`,
    },
    // Hidden when off: Billing only while payments are on or the account has billing records
    features.billing && {
      title: t.billing.settings.title,
      description: t.billing.settings.description,
      icon: CreditCard,
      href: `/${lang}/settings/billing`,
    },
    {
      title: t.contact.settingsTitle,
      description: t.contact.settingsDescription,
      icon: Mail,
      href: `/${lang}/contact?from=${encodeURIComponent(`/${lang}/settings`)}`,
    },
    // Islamic features (owner 2026-12-20, wiki E21, UNIFY §1): last, right above Notifications; its own
    // page. Hidden while every admin switch of the group is off.
    islamic.available && {
      title: islamicTranslations(lang).settings.title,
      description: islamicTranslations(lang).settings.description,
      icon: MoonStar,
      href: `/${lang}/settings/islamic`,
    },
  ].filter((section): section is { title: string; description: string; icon: typeof Settings; href: string } => Boolean(section));

  return (
    <div className="min-h-screen bg-background">
      <div className="container mx-auto max-w-4xl px-4 py-6 md:py-8">
        <InviteWelcome variant="account" />

        {/* Header */}
        <div className="mb-6">
          <h1 className="flex items-center gap-3 text-2xl md:text-3xl font-bold text-foreground">
            <Settings className="h-7 w-7 text-[var(--inline-edit-ring)]" aria-hidden="true" />
            {t.header?.settings || 'Settings'}
          </h1>
          <p className="mt-1 text-muted-foreground">
            {t.settings?.settingsDescription || 'Manage your account and preferences'}
          </p>
        </div>

        {/* Settings Sections on frosted Surfaces cards */}
        <ul className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {settingsSections.map((section) => {
            const Icon = section.icon;
            return (
              <li key={section.title}>
                <Link
                  href={section.href}
                  data-testid="settings-section"
                  data-available="true"
                  className="c group flex items-center gap-4 p-4 md:p-5 min-h-20 transition-colors hover:border-[var(--inline-edit-ring)]"
                >
                  <Icon className="h-5 w-5 shrink-0 text-[var(--inline-edit-ring)]" aria-hidden="true" />
                  <span className="flex-1 min-w-0">
                    <span className="block font-semibold text-foreground">{section.title}</span>
                    <span className="block text-sm text-muted-foreground mt-0.5">{section.description}</span>
                  </span>
                  <ChevronRight className="h-5 w-5 shrink-0 text-muted-foreground rtl:rotate-180 group-hover:text-[var(--inline-edit-ring)]" aria-hidden="true" />
                </Link>
              </li>
            );
          })}
        </ul>

        {/* Notification categories (Story 29.10) */}
        <div id="notifications" className="mt-6">
          <NotificationSettingsPanel />
        </div>
      </div>
    </div>
  );
}
