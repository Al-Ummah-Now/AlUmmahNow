'use client';

/**
 * Edits that survive a tab change (owner 2026-12-20: each tab has its own Save). An area's layout renders AreaDrafts
 * around its tabs; a field kept with useDraft keeps what was typed while the admin looks at another tab, and that tab
 * carries a dot until it is saved. Nothing is kept for a section without changes, so a tab opens with the saved
 * values. A secret is never kept here: those fields use plain state.
 */
import { createContext, useCallback, useContext, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { PageTabMarksContext, type PageTabMarks } from '@/components/PageTabs';
import { TabMark } from '@/components/TabMark';
import { useLanguage } from '@/i18n/I18nProvider';

interface DraftStore {
  values: Map<string, unknown>;
  /** Marks a section of a tab as changed or not */
  mark: (tab: string, section: string, dirty: boolean) => void;
}

const DraftContext = createContext<DraftStore | null>(null);

/** Drafts are keyed `<section>:<field>`: a section drops its own when it has no changes. */
export function dropDrafts(values: Map<string, unknown>, section: string): void {
  for (const key of [...values.keys()]) if (key.startsWith(`${section}:`)) values.delete(key);
}

export function useDraftStore(): DraftStore | null {
  return useContext(DraftContext);
}

/** useState whose value outlives the tab while its section has unsaved changes. Outside AreaDrafts it is useState. */
export function useDraft<T>(section: string, field: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const store = useContext(DraftContext);
  const key = `${section}:${field}`;
  const [value, setValue] = useState<T>(() => (store?.values.has(key) ? (store.values.get(key) as T) : typeof initial === 'function' ? (initial as () => T)() : initial));
  const latest = useRef(value);
  latest.current = value;
  const set = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => {
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(latest.current) : next;
      latest.current = resolved;
      store?.values.set(key, resolved);
      setValue(resolved);
    },
    [store, key],
  );
  return [value, set];
}

/** Around an area's layout: keeps its tabs' drafts and marks the tabs with unsaved edits. */
export function AreaDrafts({ name, children }: { name: string; children: ReactNode }) {
  const { t } = useLanguage();
  const [dirty, setDirty] = useState<Record<string, readonly string[]>>({});
  const values = useRef(new Map<string, unknown>());
  const store = useMemo<DraftStore>(
    () => ({
      values: values.current,
      mark: (tab, section, on) =>
        setDirty((all) => {
          const now = all[tab] ?? [];
          if (now.includes(section) === on) return all;
          return { ...all, [tab]: on ? [...now, section] : now.filter((s) => s !== section) };
        }),
    }),
    [],
  );
  const unsaved = (id: string) => (dirty[id]?.length ?? 0) > 0;
  const mark = (id: string, on: boolean) => <TabMark mark={on ? 'unsaved' : null} id={id} testIdPrefix={name} problemLabel={t('settingsPage.tabUnsaved')} unsavedLabel={t('settingsPage.tabUnsaved')} />;
  const marks: PageTabMarks = {
    extra: (id) => mark(id, unsaved(id)),
    extraKey: (id) => (unsaved(id) ? 'unsaved' : ''),
    moreExtra: (ids) => mark('more', ids.some(unsaved)),
  };
  return (
    <DraftContext.Provider value={store}>
      <PageTabMarksContext.Provider value={marks}>{children}</PageTabMarksContext.Provider>
    </DraftContext.Provider>
  );
}
