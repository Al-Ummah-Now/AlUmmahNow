'use client';

import { useEffect } from 'react';
import { scheduleKeepClickBeforeHydration } from '@/lib/forms/keep-click-before-hydration';

/** A button clicked before the page hydrated still does its work. Mounted once in the root layout. */
export function KeepClickBeforeHydration() {
  useEffect(() => scheduleKeepClickBeforeHydration(), []);
  return null;
}
