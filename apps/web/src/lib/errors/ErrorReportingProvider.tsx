'use client';

import { useEffect } from 'react';
import { replayBrokenRefreshes } from '@al-ummah/shared-types';
import { watchLeaving } from './leaving';
import { getReporter, reportError, setErrorContext } from './reporter';

/**
 * Mounted once in the root layout: installs the window listeners (uncaught
 * errors, unhandled rejections, failed chunk loads, flush with sendBeacon
 * when the page is hidden) and passes the server-side context (signed-in
 * usr_ id, Worker version, environment) to every report. A refresh whose data
 * breaks off is read again, so the page in use stays.
 */
export function ErrorReportingProvider({ userId, workerVersion, environment }: { userId?: string; workerVersion?: string; environment?: string }) {
  setErrorContext({ userId, workerVersion, environment });

  useEffect(() => {
    const reporter = getReporter();
    return reporter ? reporter.install() : undefined;
  }, []);

  useEffect(() => watchLeaving(), []);

  useEffect(() => replayBrokenRefreshes(window, { onBroken: (error, recovered) => reportError(error, { kind: 'caught', extra: { refresh: true, recovered } }) }), []);

  return null;
}
