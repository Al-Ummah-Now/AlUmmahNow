'use client';

/**
 * The caption versions, jobs, minutes and Quran passage Server Actions (./caption-versions.ts), settled for the browser (./settle-action.ts):
 * a call that cannot complete resolves to { ok: false, status: 0, error: 'network' } instead of
 * rejecting, so no spinner waits forever. Components and hooks import these, never ./caption-versions
 * directly (src/lib/api/__tests__/settled-imports.test.ts).
 */
import {
  listCaptionVersions as listCaptionVersionsAction,
  getReviewTranscript as getReviewTranscriptAction,
  claimReviewTranscript as claimReviewTranscriptAction,
  getCaptionVersion as getCaptionVersionAction,
  saveCaptionVersion as saveCaptionVersionAction,
  deleteCaptionVersion as deleteCaptionVersionAction,
  publishCaptionVersion as publishCaptionVersionAction,
  unpublishCaptionVersion as unpublishCaptionVersionAction,
  listCaptionJobs as listCaptionJobsAction,
  startCaptionJob as startCaptionJobAction,
  cancelCaptionJob as cancelCaptionJobAction,
  startCaptionTranslation as startCaptionTranslationAction,
  getCaptionMinutes as getCaptionMinutesAction,
  getQuranPassage as getQuranPassageAction,
} from './caption-versions';
import { settleAction } from './settle-action';

export type * from './caption-versions';

export const listCaptionVersions = settleAction('listCaptionVersions', listCaptionVersionsAction);
export const getReviewTranscript = settleAction('getReviewTranscript', getReviewTranscriptAction);
export const claimReviewTranscript = settleAction('claimReviewTranscript', claimReviewTranscriptAction);
export const getCaptionVersion = settleAction('getCaptionVersion', getCaptionVersionAction);
export const saveCaptionVersion = settleAction('saveCaptionVersion', saveCaptionVersionAction);
export const deleteCaptionVersion = settleAction('deleteCaptionVersion', deleteCaptionVersionAction);
export const publishCaptionVersion = settleAction('publishCaptionVersion', publishCaptionVersionAction);
export const unpublishCaptionVersion = settleAction('unpublishCaptionVersion', unpublishCaptionVersionAction);
export const listCaptionJobs = settleAction('listCaptionJobs', listCaptionJobsAction);
export const startCaptionJob = settleAction('startCaptionJob', startCaptionJobAction);
export const cancelCaptionJob = settleAction('cancelCaptionJob', cancelCaptionJobAction);
export const startCaptionTranslation = settleAction('startCaptionTranslation', startCaptionTranslationAction);
export const getCaptionMinutes = settleAction('getCaptionMinutes', getCaptionMinutesAction);
export const getQuranPassage = settleAction('getQuranPassage', getQuranPassageAction);
