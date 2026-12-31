'use client';

/**
 * The account context on its own, without the provider's server actions: a component that only reads who is signed
 * in (and their channels) imports it here, so it renders in tests and embeds that never load the provider.
 */
import { createContext, useContext } from 'react';
import type { MultiAccountContextValue } from './useMultiAccount';

export const MultiAccountContext = createContext<MultiAccountContextValue | null>(null);

/**
 * True while it is not known yet who the page acts as. Nothing may be sent under a name before then:
 * it would go out as the person's own profile, whatever channel they chose.
 */
export function useIdentityPending(): boolean {
  const account = useContext(MultiAccountContext);
  return !!account && account.loading && !account.user;
}

/** The signed-in account and its channel list, or null outside the provider. */
export function useAccountContext(): MultiAccountContextValue | null {
  return useContext(MultiAccountContext);
}
