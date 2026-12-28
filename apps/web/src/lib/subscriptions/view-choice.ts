'use client';

/** Grid or list on "All subscriptions": kept on this device, for every visit. */
import { useSyncExternalStore } from 'react';

export type ChannelView = 'grid' | 'list';

const KEY = 'aun:subscriptions-view';
const listeners = new Set<() => void>();
/** This page's choice: also right where storage is off */
let chosen: ChannelView | null = null;

function read(): ChannelView {
  try {
    const kept = localStorage.getItem(KEY);
    if (kept === 'grid' || kept === 'list') return kept;
    return chosen ?? 'grid';
  } catch {
    return chosen ?? 'grid';
  }
}

export function chooseView(view: ChannelView): void {
  chosen = view;
  try {
    localStorage.setItem(KEY, view);
  } catch {
    // Storage is full or off: this page still has it
  }
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
};

export const useChannelView = (): ChannelView => useSyncExternalStore(subscribe, read, () => 'grid');
