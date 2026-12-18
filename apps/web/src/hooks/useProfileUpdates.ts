import { useEffect, useRef } from 'react';
import type { Profile } from '@/interfaces';
import { subscribeProfile } from '@/lib/api/profile-cache';

/**
 * Calls `onSaved` when this tab saves the given user's profile (edit, photo, create), so a name or
 * photo already on screen follows without reading the profile again (lib/api/profile-cache).
 */
export function useProfileUpdates(userId: string | undefined, onSaved: (profile: Profile) => void): void {
  const handler = useRef(onSaved);
  useEffect(() => {
    handler.current = onSaved;
  });
  useEffect(() => {
    if (!userId) return undefined;
    return subscribeProfile((savedId, profile) => {
      if (savedId === userId && profile) handler.current(profile);
    });
  }, [userId]);
}
