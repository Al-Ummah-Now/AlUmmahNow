'use client';

/**
 * Chrome for channel settings pages: the public channel header (banner,
 * avatar, name, @handle, stats) in settings mode and the one-row PriorityStrip
 * settings tabs, filtered by the viewer's channel role (`CHANNEL_SETTINGS_PAGES`).
 * The Customize page (`/settings/channel/[id]/edit`) renders its own editable
 * ChannelHeader with in-place fields.
 */

import React from 'react';
import { useSelectedLayoutSegments } from 'next/navigation';
import type { Channel, ChannelRole } from '@al-ummah/shared-types';
import { ChannelHeader } from '@/components/Channel/ChannelHeader';
import { SettingsTabNav, type SettingsTabItem } from '@/components/settings/SettingsTabNav';
import { canOpenSettingsPage } from '@/lib/channels/permissions';
import { useLanguage } from '@/hooks/useLanguage';

export type ChannelSettingsSection =
  | 'overview'
  | 'edit'
  | 'playlists'
  | 'tabs'
  | 'sections'
  | 'community'
  | 'team'
  | 'move';

interface UseChannelSettingsTabsOptions {
  role?: ChannelRole | null;
  canMove?: boolean;
}

export function useChannelSettingsTabs(
  channelId: string,
  { role = 'owner', canMove = false }: UseChannelSettingsTabsOptions = {}
): SettingsTabItem[] {
  const { t, lang } = useLanguage();
  const base = `/${lang}/settings/channel/${channelId}`;
  // Every channel settings page except Move lives in Studio now (lib/studio/redirects.ts)
  const studio = `/${lang}/studio/${channelId}`;

  const tabs: Array<SettingsTabItem | false> = [
    canOpenSettingsPage(role, 'overview') && { key: 'overview', label: t.inlineEdit.overview, href: `${studio}/dashboard` },
    canOpenSettingsPage(role, 'edit') && { key: 'edit', label: t.inlineEdit.customize, href: `${studio}/customisation/profile` },
    canOpenSettingsPage(role, 'videos') && {
      key: 'videos',
      label: t.channel.videos,
      href: `${studio}/content/videos`,
    },
    canOpenSettingsPage(role, 'playlists') && { key: 'playlists', label: t.channel.playlists, href: `${studio}/playlists` },
    canOpenSettingsPage(role, 'tabs') && { key: 'tabs', label: t.inlineEdit.tabs, href: `${studio}/customisation/layout?view=tabs` },
    canOpenSettingsPage(role, 'sections') && { key: 'sections', label: t.inlineEdit.sections, href: `${studio}/customisation/layout?view=sections` },
    canOpenSettingsPage(role, 'community') && { key: 'community', label: t.channel.community, href: `${studio}/content/posts` },
    canOpenSettingsPage(role, 'team') && { key: 'team', label: t.channelRoles.team, href: `${studio}/settings/permissions` },
    canMove && role === 'owner' && { key: 'move', label: t.channelMoves.title, href: `${base}/move` },
  ];

  return tabs.filter((item): item is SettingsTabItem => Boolean(item));
}

export function ChannelSettingsTabs({
  channelId,
  current,
  role = 'owner',
  canMove = false,
}: {
  channelId: string;
  current: ChannelSettingsSection;
  role?: ChannelRole | null;
  canMove?: boolean;
}) {
  return (
    <SettingsTabNav
      items={useChannelSettingsTabs(channelId, { role, canMove })}
      current={current}
      testId="channel-settings-nav"
    />
  );
}

interface ChannelSettingsShellProps {
  channel: Channel | null;
  locale: string;
  role?: ChannelRole | null;
  canMove?: boolean;
  children: React.ReactNode;
}

export function ChannelSettingsShell({
  channel,
  locale,
  role = 'owner',
  canMove = false,
  children,
}: ChannelSettingsShellProps) {
  const segments = useSelectedLayoutSegments();
  const section = (segments[0] || 'overview') as ChannelSettingsSection;

  // Customize renders the editable header itself; a missing channel falls back to the page
  if (section === 'edit' || !channel) return <>{children}</>;

  return (
    <div className="min-h-screen bg-background" data-testid="channel-settings-shell">
      <ChannelHeader channel={channel} locale={locale} settings role={role ?? undefined} />
      <ChannelSettingsTabs channelId={channel.id} current={section} role={role} canMove={canMove} />
      {children}
    </div>
  );
}

export default ChannelSettingsShell;
