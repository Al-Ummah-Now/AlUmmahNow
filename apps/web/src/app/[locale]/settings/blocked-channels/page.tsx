/**
 * Blocked channels (/en/settings/blocked-channels, /ar/settings/blocked-channels; wiki AUN-VIEWER-BLOCKS).
 *
 * Available signed out too: the list is then this device's, merged into the account at sign-in.
 */

'use client';

import { BlockedChannelsSettings } from '@/components/viewer-blocks/BlockedChannelsSettings';

export default function BlockedChannelsPage() {
  return <BlockedChannelsSettings />;
}
