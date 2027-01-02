/**
 * What is typed in the campaign form and not stored yet, kept in this browser tab: a link, Back or a fresh sign-in
 * leaves the page, and the words are there again on the way back.
 */
import { newCampaignForm, type CampaignForm } from './model';

export interface AdDraft {
  form: CampaignForm;
  /** The campaign's id, made by the form before it is stored */
  id: string;
  /** The stored version the words were written over; null before the first save */
  updatedAt: string | null;
  /** The word for the approver, when it was sent and did not arrive */
  reason: string;
}

/** `campaign`: its id; none while a new one was never stored. */
const keyOf = (campaign: string | undefined) => `aun-admin-ad:${campaign ?? 'new'}`;

export function readAdDraft(campaign: string | undefined): AdDraft | null {
  try {
    const draft = JSON.parse(window.sessionStorage.getItem(keyOf(campaign)) ?? 'null') as AdDraft | null;
    if (!draft || typeof draft.id !== 'string' || typeof draft.form?.texts !== 'object') return null;
    const empty = newCampaignForm();
    // A draft of an older page may lack a field of this one
    return { ...draft, reason: draft.reason ?? '', form: { ...empty, ...draft.form, texts: { ...empty.texts, ...draft.form.texts } } };
  } catch {
    return null;
  }
}

export function keepAdDraft(campaign: string | undefined, draft: AdDraft) {
  try {
    window.sessionStorage.setItem(keyOf(campaign), JSON.stringify(draft));
  } catch {
    // storage blocked: the words live as long as the page
  }
}

export function dropAdDraft(campaign: string | undefined) {
  try {
    window.sessionStorage.removeItem(keyOf(campaign));
  } catch {
    // storage blocked: nothing was kept
  }
}
