'use client';

import React, { createContext, useContext, useMemo } from "react";
import { Channel } from "@al-ummah/shared-types";

interface ActiveChannel {
  channelId: string;
  userId: string;
  name: string;
  avatarUrl?: string;
  isMain: boolean;
}

interface ActiveChannelContextType {
  /** The channel the person acts as; null for their own profile, and while the session loads */
  activeChannel: ActiveChannel | null;
}

const ActiveChannelContext = createContext<ActiveChannelContextType | undefined>(undefined);

export interface ActiveChannelProviderProps {
  children: React.ReactNode;
  userChannels?: Channel[];
  userId?: string;
  /**
   * The session's active channel (chosen in the account menu, which may be a
   * channel the user manages rather than owns), null for the own profile.
   */
  sessionChannelId?: string | null;
}

/**
 * The channel the session acts as, for the parts of a page that show or send it. The session is the
 * only source: a stored or default channel here once made posts act as a channel while the header
 * showed the person's own profile.
 */
export const ActiveChannelProvider: React.FC<ActiveChannelProviderProps> = ({
  children,
  userChannels,
  userId,
  sessionChannelId,
}) => {
  const value = useMemo<ActiveChannelContextType>(() => {
    const channel = userId && sessionChannelId ? userChannels?.find((ch) => ch.id === sessionChannelId) : undefined;
    return {
      activeChannel: channel
        ? { channelId: channel.id, userId: channel.userId, name: channel.name, avatarUrl: channel.avatarUrl, isMain: channel.isMain }
        : null,
    };
  }, [userChannels, userId, sessionChannelId]);

  return (
    <ActiveChannelContext.Provider value={value}>
      {children}
    </ActiveChannelContext.Provider>
  );
};

export const useActiveChannel = () => {
  const context = useContext(ActiveChannelContext);
  if (!context) {
    throw new Error("useActiveChannel must be used within an ActiveChannelProvider");
  }
  return context;
};
