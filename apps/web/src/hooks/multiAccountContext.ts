'use client';

/**
 * The account context on its own, without the provider's server actions: a component that only reads who is signed
 * in (and their channels) imports it here, so it renders in tests and embeds that never load the provider.
 */
import { createContext, useContext } from 'react';
import type { MultiAccountContextValue } from './useMultiAccount';

export const MultiAccountContext = createContext<MultiAccountContextValue | null>(null);

/** The signed-in account and its channel list, or null outside the provider. */
export function useAccountContext(): MultiAccountContextValue | null {
  return useContext(MultiAccountContext);
}
