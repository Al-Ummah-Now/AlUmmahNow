'use client';

import { useEffect } from 'react';
import { replayBrokenRefreshes } from '@al-ummah/shared-types';
import { watchLeaving } from './leaving';
import { errorReporter, reportError, setErrorContext } from './reporter';

/**
 * Installs the browser reporter once (window error, unhandledrejection,
 * failed /_next/ chunk loads, flush on page hide), and reads a refresh again when its
 * data breaks off, so the page in use stays. Mounted in the root layout.
 */
export function ErrorReportingProvider({ locale, theme }: { locale: string; theme: string }) {
  useEffect(() => {
    setErrorContext({ locale, theme });
  }, [locale, theme]);

  useEffect(() => errorReporter.install(), []);

  useEffect(() => watchLeaving(), []);

  useEffect(() => replayBrokenRefreshes(window, { onBroken: (error, recovered) => reportError(error, { kind: 'caught', extra: { refresh: true, recovered } }) }), []);

  return null;
}

/** Adds the signed-in admin's usr_ id to reports. Mounted in the protected layout. */
export function ErrorReportingIdentity({ userId }: { userId?: string }) {
  useEffect(() => {
    setErrorContext({ userId: userId && userId.startsWith('usr_') ? userId : undefined });
    return () => setErrorContext({ userId: undefined });
  }, [userId]);

  return null;
}
