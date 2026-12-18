import { fillTemplate, type StudioReprocessOutcome, type StudioTranslations } from '@al-ummah/shared-types';
import { StudioFetchError } from './content-client';

type Text = StudioTranslations['videos']['reprocess'];

export function reprocessNotice(
  text: Text, locale: string, outcomes: readonly StudioReprocessOutcome[], bulk: boolean,
): string {
  const messages = [];
  const queued = outcomes.filter((outcome) => outcome === 'queued').length;
  if (queued) messages.push(bulk ? fillTemplate(locale, text.bulkQueued, { count: queued }) : text.queued);
  for (const outcome of ['team_review', 'cooldown', 'upload_again', 'unavailable'] as const) {
    if (outcomes.includes(outcome)) messages.push(text[outcome]);
  }
  return messages.join(' ') || text.noEligible;
}

export function reprocessErrorText(text: Text, error: unknown): string {
  return error instanceof StudioFetchError && error.status === 403 ? text.forbidden : text.unavailable;
}
