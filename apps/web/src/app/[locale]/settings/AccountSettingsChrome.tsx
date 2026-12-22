'use client';

import React from 'react';
import { useSelectedLayoutSegments } from 'next/navigation';
import { AccountSettingsHeader, type AccountSettingsSection } from '@/components/settings/AccountSettingsHeader';

const ACCOUNT_SECTIONS = new Set<AccountSettingsSection>([
  'public-profile',
  'upload-defaults',
  'channel-invites',
  'tier',
  'billing',
  'privacy',
  'blocked-channels',
  'not-interested',
  'islamic',
]);

/**
 * Account-level settings pages get the identity header and PriorityStrip tabs.
 * Move channel (`(move)`) renders its own chrome; every other channel settings
 * page is in Studio (lib/studio/redirects.ts).
 */
export function AccountSettingsChrome({ children }: { children: React.ReactNode }) {
  const segments = useSelectedLayoutSegments();
  const first = segments[0];
  if (first === '(move)') return <>{children}</>;
  const current: AccountSettingsSection = ACCOUNT_SECTIONS.has(first as AccountSettingsSection)
    ? (first as AccountSettingsSection)
    : 'account';
  return (
    <>
      <AccountSettingsHeader current={current} />
      {children}
    </>
  );
}
