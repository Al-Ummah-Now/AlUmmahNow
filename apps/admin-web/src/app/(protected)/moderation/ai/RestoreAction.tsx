'use client';

/** The signals list's Restore, wired to the API (RestoreButton itself takes the call as a prop). */
import { setAiSignalVisibility } from '@/lib/api/admin';
import { RestoreButton } from './RestoreButton';

export function RestoreAction({ signalId }: { signalId: string }) {
  return <RestoreButton signalId={signalId} restoreItem={(id) => setAiSignalVisibility(id, false)} />;
}
