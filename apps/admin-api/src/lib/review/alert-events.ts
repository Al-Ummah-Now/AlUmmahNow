/**
 * Tells the processor what a reviewer did, for the Admin app alerts (processor review-alerts/consumer.ts): a claim or a
 * decision stops the escalations and takes the alert off the other devices; opening is only measured.
 */
import type { ReviewAlertPayload } from '@al-ummah/shared-types';
import type { AdminBindings } from '../../base/types';
import { logger } from '../logger';
import { callProcessor } from '../processor-client';

/** Never fails the reviewer's request: an alert that stays a little longer is not worth an error. */
export async function sendReviewEvent(env: unknown, event: 'opened' | 'claimed' | 'decided', reviewId: string, userId: string): Promise<void> {
  const payload: ReviewAlertPayload = { event, reviewId, userId, at: Date.now() };
  try {
    await callProcessor(env as AdminBindings, '/internal/review-alerts/events', 'POST', payload);
  } catch (error) {
    logger.warn('[Review] The alerts were not told', { reviewId, event, error: error instanceof Error ? error.message : String(error) });
  }
}
