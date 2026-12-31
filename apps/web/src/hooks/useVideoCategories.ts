'use client';

/**
 * The video categories (admin-managed): `active` for pickers and filters,
 * `all` (retired included) for labels. Starts with the cached or built-in list
 * and updates when the live one arrives (lib/api/categories.ts).
 *
 * useVideoCategories is for Studio and the upload forms; what viewers see uses useViewerCategories.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  categoryLabelIn,
  getCategoriesState,
  loadCategories,
  subscribeCategories,
  type CategoriesState,
  type WebVideoCategory,
} from '@/lib/api/categories';

export interface VideoCategoriesState {
  all: WebVideoCategory[];
  active: WebVideoCategory[];
  /** Label in a language; null for an unknown value */
  label: (value: string | null | undefined, lang: string) => string | null;
}

function useCategoriesState(): CategoriesState {
  const [state, setState] = useState<CategoriesState>(getCategoriesState);
  useEffect(() => {
    const unsubscribe = subscribeCategories(setState);
    void loadCategories().then(setState);
    return unsubscribe;
  }, []);
  return state;
}

export function useVideoCategories(): VideoCategoriesState {
  return useLabelled(useCategoriesState().list);
}

export interface ViewerCategoriesState extends VideoCategoriesState {
  /** Viewers may see categories. False until the API has said so, so hidden ones never flash up */
  shown: boolean;
  /** The admin hides them now */
  hidden: boolean;
  /** Still waiting for the first answer */
  pending: boolean;
}

const NONE: WebVideoCategory[] = [];

/** The categories as viewers may see them: none while the admin hides them (Features page switch `videoCategories`). */
export function useViewerCategories(): ViewerCategoriesState {
  const state = useCategoriesState();
  const shown = state.hidden === false;
  return { ...useLabelled(shown ? state.list : NONE), shown, hidden: state.hidden === true, pending: !state.read };
}

function useLabelled(all: WebVideoCategory[]): VideoCategoriesState {
  const active = useMemo(() => all.filter((c) => !c.retired), [all]);
  const label = useCallback((value: string | null | undefined, lang: string) => categoryLabelIn(all, value, lang), [all]);
  return { all, active, label };
}
