"use client";

import { useMemo } from "react";
import { useAuth } from "@/components/AuthProvider/authContext";
import { useMultiAccount } from "@/hooks/useMultiAccount";
import { ActiveChannelProvider } from "@/contexts/ActiveChannelContext";
import type { Channel } from "@al-ummah/shared-types";
import { LostIdentityNotice, SuspendedChannelNotice } from "@/components/VideosNotices";

interface ActiveChannelWrapperProps {
  children: React.ReactNode;
}

/**
 * Client component wrapper for ActiveChannelProvider.
 *
 * Uses the channels already held in the session (MultiAccountProvider) instead
 * of fetching them: this wrapper is in the root layout, and the previous
 * listChannels({ limit: 100 }) Server Action ran on every page, took ~2s and,
 * because Server Actions run one at a time, delayed every other action on the
 * page (e.g. loading the profile). reloadChannels() keeps the session current
 * after channel changes.
 */
export function ActiveChannelWrapper({ children }: ActiveChannelWrapperProps) {
  const { user } = useAuth();
  const { user: sessionUser, lostAccount, dismissLostAccount, switchToChannel } = useMultiAccount();
  const sessionChannels = sessionUser?.channels;

  const channels = useMemo(
    () => (sessionChannels ?? []) as unknown as Channel[],
    [sessionChannels],
  );
  const activeChannel = sessionUser?.channel ?? null;
  // A list can miss the active channel for a while: it is still who the page acts as
  const known = useMemo(
    () => (activeChannel && !channels.some((ch) => ch.id === activeChannel.id) ? [activeChannel as unknown as Channel, ...channels] : channels),
    [activeChannel, channels],
  );

  return (
    <ActiveChannelProvider userChannels={known} userId={user?.id} sessionChannelId={activeChannel?.id ?? null}>
      {/* Dismissing the lost channel settles on the own profile, here and in every other tab */}
      <LostIdentityNotice
        lostChannel={sessionUser?.lostChannel ?? null}
        lostAccount={lostAccount ?? null}
        currentAccount={sessionUser?.displayName || sessionUser?.email || ''}
        onDismissChannel={() => void switchToChannel(null)}
        onDismissAccount={dismissLostAccount}
      />
      <SuspendedChannelNotice channels={channels} />
      {children}
    </ActiveChannelProvider>
  );
}
