/** The Ads pages without React: the campaign form's values, what the server refused in words, and how dates read. */
import {
  AD_IMAGE,
  AD_LANGUAGES,
  AD_LINK_PROBLEMS,
  AD_TIME_ZONE,
  cropRect,
  dateTimeFormat,
  type AdCampaignInput,
  type AdCampaignState,
  type AdCampaignView,
  type AdLanguage,
  type AdPlatform,
  type AdSponsorInput,
  type AdSponsorView,
  type AdSurface,
  type AdWeight,
  type ThumbnailCropSize,
} from '@al-ummah/shared-types';
import type { ChipTone } from '@/components/content/parts';
import type { Locale } from '@/i18n/config';
import type { MessageKey, Translator } from '@/i18n/translate';
import type { ActionResult } from '@/lib/api/errors';

export type AdsResult<T> = ActionResult<T> & { fields?: Record<string, string> };
export type AdsFailure = Extract<AdsResult<unknown>, { ok: false }>;

export const AD_STATE_TONE: Readonly<Record<AdCampaignState, ChipTone>> = { draft: 'neutral', pending: 'warn', scheduled: 'info', showing: 'good', stopped: 'bad', ended: 'neutral' };

// ---------------------------------------------------------------------------------------------------
// The campaign form
// ---------------------------------------------------------------------------------------------------

export interface AdTextsForm {
  headline: string;
  body: string;
  alt: string;
}

export interface CampaignForm {
  sponsorId: string;
  name: string;
  paidByEn: string;
  paidByAr: string;
  linkUrl: string;
  imageKey: string;
  imageUrl: string;
  texts: Record<AdLanguage, AdTextsForm>;
  surfaces: AdSurface[];
  platforms: AdPlatform[];
  languages: AdLanguage[];
  firstDay: string;
  lastDay: string;
  weight: AdWeight;
}

const noTexts = (): AdTextsForm => ({ headline: '', body: '', alt: '' });

export function newCampaignForm(): CampaignForm {
  return { sponsorId: '', name: '', paidByEn: '', paidByAr: '', linkUrl: '', imageKey: '', imageUrl: '', texts: { en: noTexts(), ar: noTexts() }, surfaces: ['home', 'watch'], platforms: ['web'], languages: ['en', 'ar'], firstDay: '', lastDay: '', weight: 1 };
}

export function campaignFormOf({ name, latest }: AdCampaignView): CampaignForm {
  const texts = (language: AdLanguage): AdTextsForm => {
    const t = latest.texts[language];
    return t ? { headline: t.headline, body: t.body ?? '', alt: t.alt } : noTexts();
  };
  const { sponsor, linkUrl, imageKey, imageUrl, surfaces, platforms, languages, firstDay, lastDay, weight } = latest;
  return { sponsorId: sponsor.id, name, paidByEn: latest.paidByEn ?? '', paidByAr: latest.paidByAr ?? '', linkUrl, imageKey, imageUrl, texts: { en: texts('en'), ar: texts('ar') }, surfaces, platforms, languages, firstDay, lastDay, weight };
}

/** What is sent. Texts of a language that is not chosen go along only when they are complete, so they are not lost. */
export function campaignInput(form: CampaignForm): AdCampaignInput {
  const { imageUrl: _shownOnly, texts, ...rest } = form;
  const sent: AdCampaignInput['texts'] = {};
  for (const language of AD_LANGUAGES) {
    const t = texts[language];
    if (form.languages.includes(language) || (t.headline.trim() && t.alt.trim())) sent[language] = { headline: t.headline, body: t.body.trim() || null, alt: t.alt };
  }
  return { ...rest, paidByEn: form.paidByEn.trim() || null, paidByAr: form.paidByAr.trim() || null, texts: sent };
}

/** Whether this admin could approve the ad as it is, and could not once they change it: whoever writes a part of it can't. */
export const editEndsApproval = (c: Pick<AdCampaignView, 'createdBy' | 'latest'>, viewerId: string | undefined): boolean => !!viewerId && c.createdBy !== viewerId && c.latest.createdBy !== viewerId;

export const sponsorInputOf = (s: AdSponsorView): AdSponsorInput => ({ nameEn: s.nameEn, nameAr: s.nameAr, website: s.website, kind: s.kind, internalNote: s.internalNote });

// ---------------------------------------------------------------------------------------------------
// What the server refused
// ---------------------------------------------------------------------------------------------------

const ERRORS = [
  'forbidden', 'not_found', 'version_conflict', 'change_pending', 'sponsor_has_campaigns', 'stop_first', 'not_running', 'already_approved', 'dates_over', 'ad_link_refused', 'platform_not_open',
  'already_excluded', 'deleted', 'sponsor_deleted', 'invalid_reason', 'invalid_request', 'invalid_target', 'target_not_found', 'no_file', 'invalid_image', 'image_size', 'image_service_unavailable', 'invalid_file_type', 'propose_not_allowed', 'nobody_can_approve',
] as const;

/** The message of a refused change. */
export function adsErrorKey(failure: Pick<AdsFailure, 'code' | 'fields'> & { status?: number }): MessageKey {
  if (failure.status === 401) return 'ads.errors.signed_out';
  const code = (ERRORS as readonly string[]).includes(failure.code ?? '') ? failure.code : 'failed';
  return `ads.errors.${code}` as MessageKey;
}

/** A refused change in words; `withFields` adds what is wrong with each field, for a page that has no fields to show it at. */
export function adsErrorText(failure: AdsFailure, t: Translator, withFields: boolean): string {
  const fields = withFields ? Object.values(failure.fields ?? {}).map((code) => t(adsFieldKey(code))) : [];
  return [...new Set([t(adsErrorKey(failure)), ...fields])].join(' ');
}

const LINK_PROBLEMS: readonly string[] = [...AD_LINK_PROBLEMS, 'not_public', 'dns_failed', 'too_many_redirects', 'unreachable'];
const FIELD_PROBLEMS: readonly string[] = [...LINK_PROBLEMS, 'too_big', 'control_characters', 'dates_invalid', 'paid_by_missing', 'refused'];

/** The message beside one field: what is wrong with it, or that it is needed. */
export function adsFieldKey(code: string): MessageKey {
  return `ads.problems.${FIELD_PROBLEMS.includes(code) ? code : 'required'}` as MessageKey;
}

/** Why the daily check could not open an approved link. */
export const adsLinkKey = (problem: string): MessageKey => `ads.problems.${LINK_PROBLEMS.includes(problem) ? problem : 'unreachable'}` as MessageKey;

/** What the newest version waits for when people see an older one: an approval, or to be sent. */
export function adNewVersion(c: Pick<AdCampaignView, 'approved' | 'requestId'>): 'waiting' | 'unsent' | null {
  if (!c.approved) return null;
  return c.requestId ? 'waiting' : 'unsent';
}

/** The narrowest part of a picture that is still sharp on the card: half the size it is kept at. */
export const AD_PICTURE_MIN_WIDTH = AD_IMAGE.width / 2;
/** How far a picture can be zoomed before the part that is kept is too small; under 1 the picture itself is. */
export const adPictureZoom = (size: ThumbnailCropSize): number => cropRect(size, AD_IMAGE.width / AD_IMAGE.height, 1, 0, 0).sw / AD_PICTURE_MIN_WIDTH;

// ---------------------------------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------------------------------

export const adSponsorName = (s: { nameEn: string; nameAr: string }, locale: Locale): string => (locale === 'ar' ? s.nameAr : s.nameEn);

/** "Jan 5 – Feb 4, 2027": whole days, as they were chosen (US Eastern). */
export function adDaysText(window: { startsAt: string; endsAt: string }, locale: Locale): string {
  const format = dateTimeFormat(locale, { month: 'short', day: 'numeric', year: 'numeric', timeZone: AD_TIME_ZONE });
  // The stored end is the first moment after the last day
  return format.formatRange(new Date(window.startsAt), new Date(Date.parse(window.endsAt) - 1));
}
