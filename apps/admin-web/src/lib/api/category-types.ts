/** admin-api /api/video-categories shapes (apps/admin-api/src/routers/videoCategories.router.ts). */
export interface VideoCategoryAdminView {
  value: string;
  label: { en: string; ar: string };
  hint: string;
  position: number;
  retired: boolean;
  /** For kids: its videos count as made for kids and are checked before it shows them */
  kids: boolean;
  videoCount: number;
  updatedAt: number | null;
}

export interface VideoCategoryAdminList {
  categories: VideoCategoryAdminView[];
  limits: { label: number; hint: number; max: number };
  canManage: boolean;
}

export interface VideoCategoryInput {
  value?: string;
  labelEn: string;
  labelAr: string;
  hint?: string;
  kids?: boolean;
  /** The admin was asked whether a category named for children is for kids, and said no */
  kidsAnswered?: boolean;
}

export interface VideoCategoryPatch {
  labelEn?: string;
  labelAr?: string;
  hint?: string;
  retired?: boolean;
  kids?: boolean;
  kidsAnswered?: boolean;
}

export interface VideoCategoryHistoryEntry {
  id: string;
  value: string;
  previous: Record<string, unknown> | null;
  change: { action: 'create' | 'update' | 'retire' | 'restore' | 'reorder'; details?: Record<string, unknown> };
  actorId: string;
  actorName: string | null;
  createdAt: string;
}
