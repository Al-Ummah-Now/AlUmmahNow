import { Suspense, type ReactNode } from 'react';
import { getHelpNetworks } from '@/lib/help/social-server';
import { HelpNetworksProvider } from './HelpNetworks';

async function WithNetworks({ children }: { children: ReactNode }) {
  const networks = await getHelpNetworks();
  return <HelpNetworksProvider networks={networks}>{children}</HelpNetworksProvider>;
}

/** Stream the optional network names after the rest of Help is readable. */
export function HelpNetworkContent({ children }: { children: ReactNode }) {
  return <Suspense fallback={children}><WithNetworks>{children}</WithNetworks></Suspense>;
}
