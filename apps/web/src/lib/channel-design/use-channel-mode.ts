'use client';

import { useSyncExternalStore } from 'react';

type Forced = 'light' | 'dark' | null;

function read(): Forced {
  const mode = document.documentElement.dataset.channelMode;
  return mode === 'light' || mode === 'dark' ? mode : null;
}

function subscribe(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-channel-mode'] });
  return () => observer.disconnect();
}

/**
 * The mode a channel page is shown in when its channel has one only (html[data-channel-mode], set by
 * the root layout and components/Channel/ChannelDesignScope); null on other pages and with both modes.
 */
export function useChannelForcedMode(): Forced {
  return useSyncExternalStore(subscribe, read, () => null);
}
