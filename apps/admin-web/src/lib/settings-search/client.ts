'use client';

/**
 * Loads the settings index the first time the search opens and keeps it for the visit; pages never carry it. An
 * index older than ten minutes is read again behind the one in use, so a renamed tier shows up.
 */
import { useEffect, useState } from 'react';
import { logger } from '@/lib/logger-client';
import type { SettingsIndex } from './index-types';
import { prepareSettings, type SearchableSetting } from './match';

const FRESH_MS = 10 * 60_000;
let loaded: { at: number; settings: SearchableSetting[] } | null = null;
let loading: Promise<SearchableSetting[]> | null = null;

function load(): Promise<SearchableSetting[]> {
  loading ??= fetch('/api/settings-search', { headers: { Accept: 'application/json' }, cache: 'no-store' })
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const settings = prepareSettings((await res.json()) as SettingsIndex);
      loaded = { at: Date.now(), settings };
      return settings;
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

export type SettingsSearchState = { settings: readonly SearchableSetting[]; status: 'loading' | 'ready' | 'failed' };

export function useSettingsIndex(open: boolean): SettingsSearchState {
  const [state, setState] = useState<SettingsSearchState>({ settings: loaded?.settings ?? [], status: loaded ? 'ready' : 'loading' });
  useEffect(() => {
    if (!open) return;
    if (loaded && Date.now() - loaded.at < FRESH_MS) {
      setState({ settings: loaded.settings, status: 'ready' });
      return;
    }
    let gone = false;
    if (!loaded) setState({ settings: [], status: 'loading' });
    load()
      .then((settings) => {
        if (!gone) setState({ settings, status: 'ready' });
      })
      .catch((error: unknown) => {
        logger.warn('[palette] Settings index failed', { error: error instanceof Error ? error.message : String(error) });
        // An older index still works; without one the search says so
        if (!gone && !loaded) setState({ settings: [], status: 'failed' });
      });
    return () => {
      gone = true;
    };
  }, [open]);
  return state;
}
