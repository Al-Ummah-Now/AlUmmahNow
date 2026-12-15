/** The "Make missing MP4s" panel's rules (pure). */
import type { Mp4MissingRun } from '@al-ummah/shared-types';

/** Pages still running, or jobs still out: the figures will move. */
export const mp4MissingActive = (run: Mp4MissingRun | null | undefined): boolean =>
  !!run && (run.status === 'running' || (run.outcomes?.pending ?? 0) > 0);

/** The Errors page's needs-action tab, searched for the MP4 failures' message (api-videos applyMp4Event). */
export const mp4MissingErrorsHref = (): string => `/errors?tab=needs-action&q=${encodeURIComponent('to an MP4 failed after its retries')}`;
