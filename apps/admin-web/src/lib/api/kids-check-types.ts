/** admin-api /api/review/kids shapes (apps/admin-api/src/routers/kidsChecks.router.ts). */
import type { KidsCheckConfig, KidsCheckState, KidsCheckView } from '@al-ummah/shared-types';

export type KidsCheckListView = 'decide' | KidsCheckState | 'all';

export interface KidsCategoryChoice {
  value: string;
  label: { en: string; ar: string };
  retired: boolean;
  kids: boolean;
}

export interface KidsCheckRowView extends Omit<KidsCheckView, 'log'> {
  title: string | null;
  titleLocalized: Record<string, string> | null;
  thumbnailUrl: string | null;
  channelName: string | null;
  decidedName: string | null;
  /** Sent to child safety: this admin may not open its details */
  restricted: boolean;
}

export interface KidsCheckListResult {
  items: KidsCheckRowView[];
  total: number;
  limit: number;
  offset: number;
  counts: Record<KidsCheckListView, number>;
  categories: KidsCategoryChoice[];
}

export interface KidsCheckDetailView extends KidsCheckView {
  video: {
    title: string | null;
    titleLocalized: Record<string, string> | null;
    description: string | null;
    descriptionLocalized: Record<string, string> | null;
    tags: string[];
    thumbnailUrl: string | null;
    duration: number | null;
    category: string | null;
    kidsCategory: boolean;
    marked: boolean;
    ageRestricted: boolean;
  } | null;
  channelName: string | null;
  decidedName: string | null;
  restricted: boolean;
  categories: KidsCategoryChoice[];
  history: Array<{ action: string; actorId: string | null; actorName: string | null; at: string; details: Record<string, unknown> | null }>;
}

export interface KidsCheckSettingsView {
  config: KidsCheckConfig & { updatedAt: string | null; updatedBy: string | null };
  usage: { day: string; calls: number; neurons: number; usd: number };
  canManage: boolean;
}
