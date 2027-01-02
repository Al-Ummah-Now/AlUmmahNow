/** What admin-api answers about ads (wiki AUN-ADS; admin-api /api/ads), for the videos admin. */
import type { AdCampaignState, AdCampaignStatus, AdCountEvent, AdLanguage, AdPlatform, AdSponsorKind, AdSurface, AdWeight } from './ads.ts';
import type { AdLinkCheckProblem, AdTexts } from './ads-input.ts';

export interface AdSponsorView {
  id: string;
  nameEn: string;
  nameAr: string;
  website: string;
  kind: AdSponsorKind;
  internalNote: string | null;
  createdBy: string;
  createdAt: string;
  /** Sent back with an edit: a sponsor someone else changed meanwhile is not written over */
  updatedAt: string;
  refused: { at: string; by: string; reason: string } | null;
  deletedAt: string | null;
}

/** One version of a campaign, as it was written. */
export interface AdRevisionView {
  revision: number;
  sponsor: { id: string; nameEn: string; nameAr: string; kind: AdSponsorKind; website: string };
  paidByEn: string | null;
  paidByAr: string | null;
  linkUrl: string;
  imageKey: string;
  imageUrl: string;
  texts: Partial<Record<AdLanguage, AdTexts & { creativeId: string }>>;
  surfaces: AdSurface[];
  platforms: AdPlatform[];
  languages: AdLanguage[];
  /** US Eastern days */
  firstDay: string;
  lastDay: string;
  startsAt: string;
  endsAt: string;
  weight: AdWeight;
  createdBy: string;
  createdAt: string;
}

export interface AdCampaignView {
  id: string;
  sponsorId: string;
  name: string;
  status: AdCampaignStatus;
  state: AdCampaignState;
  /** The newest version: what the form edits and what an approval is asked for */
  latest: AdRevisionView;
  /** The version people see, when it is not the newest */
  approved: AdRevisionView | null;
  approvedRevision: number | null;
  approvedAt: string | null;
  approvedBy: string | null;
  /** The approval request that is open; the campaign can't be edited until it is decided or withdrawn */
  requestId: string | null;
  stopped: { at: string; by: string; reason: string } | null;
  link: { checkedAt: string | null; failures: number; problem: AdLinkCheckProblem | null };
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface AdCounts {
  shown: number;
  /** Null where nobody can count it: the code on a TV is scanned with a phone */
  opened: number | null;
}

export interface AdDayResult extends AdCounts {
  /** US Eastern */
  day: string;
  /** Analytics Engine kept a sample of that day and the numbers are scaled up from it */
  estimated: boolean;
  /** Read just now: the day isn't over, or not added up yet */
  soFar: boolean;
}

/**
 * What a day's count was far above: the ad's usual day; the most of its first days; the openings of the website's pages; (opened)
 * the times it was shown; or a fixed number, when there is nothing else to compare with.
 */
export const AD_UNUSUAL_WHY = ['usual', 'early', 'pages', 'pressed', 'limit'] as const;

/** A finished day on which an ad was counted unusually often (docs/features/ads.md §Unusual days). */
export interface AdUnusualCount {
  /** US Eastern */
  day: string;
  platform: AdPlatform;
  event: AdCountEvent;
  count: number;
  why: (typeof AD_UNUSUAL_WHY)[number];
  /** The number `why` names, that day */
  compared: number;
}

/** What a campaign's ads did, over all its versions. Counts of openings of a page, never of people. */
export interface AdResults {
  total: AdCounts;
  /** Oldest first. A day without a line has no counts */
  days: AdDayResult[];
  surfaces: (AdCounts & { key: AdSurface })[];
  languages: (AdCounts & { key: AdLanguage })[];
  platforms: (AdCounts & { key: AdPlatform })[];
  /** Reports from people, decided ones too */
  reports: number;
  /** Days that were counted unusually often, oldest first: for the admins, never in the sponsor's report */
  unusual: AdUnusualCount[];
  /** Finished days the ad ran on whose counts are in none of these numbers, oldest first. The night catches up with them for three months */
  missing: string[];
  /** Whether today's numbers are in: `unavailable` when they can't be read now, `not_set_up` where nothing is counted */
  today: 'read' | 'unavailable' | 'not_set_up';
}

export interface AdPlatformView {
  platform: AdPlatform;
  enabled: boolean;
  /** False while the platform's store has not answered: it can't be turned on */
  open: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
}

export const AD_EXCLUSION_TYPES = ['video', 'channel'] as const;
export type AdExclusionType = (typeof AD_EXCLUSION_TYPES)[number];

export interface AdExclusionView {
  type: AdExclusionType;
  id: string;
  title: string | null;
  titleLocalized: { en?: string; ar?: string } | null;
  reason: string;
  createdBy: string;
  createdAt: string;
}

/** `GET /api/ads` of admin-api: the page's settings. */
export interface AdsAdminState {
  canManage: boolean;
  /** The `ads` switch. Off: nothing shows, whatever the platforms say */
  switchOn: boolean;
  platforms: AdPlatformView[];
}

/** The version a report is about, as people saw it, for whoever decides the report: moderators too, who don't have the Ads pages. */
export interface ReportedAdView {
  campaignId: string;
  revision: number;
  language: AdLanguage;
  /** In the ad's language, like the texts */
  sponsor: string;
  paidBy: string | null;
  headline: string;
  body: string | null;
  alt: string;
  imageUrl: string;
  linkUrl: string;
  /** The version that shows now or will show: what "Stop the ad" stops. Null when none does */
  showing: number | null;
  /** The number of a version that waits for approval: "Stop the ad" closes that request */
  waiting: number | null;
  /** The reader wrote or approved this version */
  own: boolean;
  /** The reader has the Ads pages */
  canOpen: boolean;
}
