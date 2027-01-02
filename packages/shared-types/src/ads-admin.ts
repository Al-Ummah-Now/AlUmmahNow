/** What admin-api answers about ads (docs/features/ads.md; admin-api /api/ads), for the videos admin. */
import type { AdPriority, AdSurface } from './ads.ts';

/** What people see: a picture, or a video with the still that stands for it. Addresses. */
export interface AdMedia {
  image: string;
  video: string | null;
}

/** One row of the Ads page. */
export interface AdView {
  id: string;
  on: boolean;
  media: AdMedia;
  /** What the card says: the link's domain, or the app's name for a page in a store */
  name: string;
  link: string;
  surfaces: AdSurface[];
  /** US Eastern days; null: from now, and until it is turned off */
  firstDay: string | null;
  lastDay: string | null;
  priority: AdPriority;
  /** Openings of a page, never people */
  shown: number;
  opened: number;
}

/** `GET /api/ads` of admin-api. */
export interface AdsAdminState {
  ads: AdView[];
}

/** A channel or video that never has ads (`ad_exclusions`). */
export const AD_EXCLUSION_TYPES = ['video', 'channel'] as const;
export type AdExclusionType = (typeof AD_EXCLUSION_TYPES)[number];

/** The ad a report is about, for whoever decides the report: moderators too, who don't have the Ads page. */
export interface ReportedAdView {
  media: AdMedia;
  name: string;
  link: string;
  on: boolean;
  /** The reader has the Ads page */
  canOpen: boolean;
}
