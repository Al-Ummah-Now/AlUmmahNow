'use client';

/**
 * A settings page (or tab) with one Save, always last (owner 2026-12-20). Its sections are the cards as they were,
 * each with its own fields, checks, error and history; a section's fields sit in a SettingsForm, which has no button
 * of its own and tells the page whether it has changes. The page's Save saves every changed section, in page order,
 * and stops at the first one that fails, so nothing is reported saved that was not.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useTransition, type FormEvent, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useLanguage } from '@/i18n/I18nProvider';
import { ErrorAlert, primaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { dropDrafts, useDraftStore } from './AreaDrafts';
import { PageSave } from './PageSave';

/** true: saved. false: not saved, the section says why. null: the section asks something first (a confirmation). */
export type SectionSaveResult = boolean | null;

interface SectionState {
  dirty: boolean;
  busy: boolean;
  canSave: boolean;
}

interface SectionHandle {
  form: () => HTMLFormElement | null;
  save: () => Promise<SectionSaveResult>;
}

interface SettingsPageValue {
  tab?: string;
  report: (id: string, state: SectionState | null) => void;
  handles: Map<string, SectionHandle>;
  saveAll: () => Promise<void>;
  refresh: () => void;
}

const SettingsPageContext = createContext<SettingsPageValue | null>(null);

/** The changed sections in page order (their forms' place in the document). */
export function inPageOrder<T extends { form: () => Node | null }>(sections: T[]): T[] {
  return [...sections].sort((a, b) => {
    const [x, y] = [a.form(), b.form()];
    if (!x || !y) return 0;
    return x.compareDocumentPosition(y) & 4 /* Node.DOCUMENT_POSITION_FOLLOWING */ ? -1 : 1;
  });
}

/** Saves one after the other; stops at the first that is not saved. `failed` is that section. */
export async function saveInTurn<T extends { save: () => Promise<SectionSaveResult> }>(sections: T[]): Promise<{ saved: T[]; failed: T | null; asking: boolean }> {
  const saved: T[] = [];
  for (const section of sections) {
    const result = await section.save();
    if (result === null) return { saved, failed: null, asking: true };
    if (!result) return { saved, failed: section, asking: false };
    saved.push(section);
  }
  return { saved, failed: null, asking: false };
}

/**
 * Reads the page's saved values again after a save. The page's Save stays busy until they are here: until then the
 * sections compare with the values from before the save, and a change back to those would look like no change.
 */
export function useSettingsRefresh(): () => void {
  const page = useContext(SettingsPageContext);
  if (!page) throw new Error('[settings-page] useSettingsRefresh outside a SettingsPage');
  return page.refresh;
}

interface SettingsPageProps {
  children: ReactNode;
  /** The nav-model tab this page is, so the tab carries a dot while it has unsaved changes (AreaDrafts) */
  tab?: string;
  /** Whether this admin may save anything here, when the page knows: the first paint then has Save (else it follows the sections) */
  canSave?: boolean;
  className?: string;
}

export function SettingsPage({ children, tab, canSave, className = 'space-y-6' }: SettingsPageProps) {
  const { t } = useLanguage();
  const [sections, setSections] = useState<Record<string, SectionState>>({});
  const handles = useRef(new Map<string, SectionHandle>());
  const states = useRef(sections);
  states.current = sections;
  const [saving, setSaving] = useState(false);
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const refresh = useCallback(() => startRefresh(() => router.refresh()), [router]);
  const running = useRef(false);
  const [outcome, setOutcome] = useState<'saved' | 'failed' | null>(null);

  const report = useCallback((id: string, state: SectionState | null) => {
    setSections((all) => {
      if (!state) {
        if (!(id in all)) return all;
        const { [id]: _gone, ...rest } = all;
        return rest;
      }
      const now = all[id];
      if (now && now.dirty === state.dirty && now.busy === state.busy && now.canSave === state.canSave) return all;
      return { ...all, [id]: state };
    });
    // A new change only: a section whose saved values come back with a refresh is still "changed" for a moment after its save
    if (state?.dirty && !states.current[id]?.dirty) setOutcome((o) => (o === 'saved' ? null : o));
  }, []);

  const saveAll = useCallback(async () => {
    if (running.current) return;
    const changed = inPageOrder(
      [...handles.current.entries()].filter(([id]) => states.current[id]?.dirty && states.current[id]?.canSave).map(([id, handle]) => ({ id, ...handle })),
    );
    if (!changed.length) return;
    // The browser's own checks (required, min, max) for every section first: none is saved while one has a value to fix
    if (changed.some((s) => s.form()?.noValidate === false && !s.form()?.reportValidity())) return;
    running.current = true;
    setSaving(true);
    setOutcome(null);
    try {
      const { failed, asking } = await saveInTurn(changed);
      if (failed) {
        logger.warn('[settings-page] A section was not saved', { section: failed.id });
        failed.form()?.scrollIntoView({ block: 'center' });
      }
      setOutcome(failed ? 'failed' : asking ? null : 'saved');
    } finally {
      running.current = false;
      setSaving(false);
    }
  }, []);

  const value = useMemo<SettingsPageValue>(() => ({ tab, report, handles: handles.current, saveAll, refresh }), [tab, report, saveAll, refresh]);
  const all = Object.values(sections);
  const editable = canSave ?? all.some((s) => s.canSave);
  const dirty = all.some((s) => s.dirty && s.canSave);
  const busy = saving || refreshing || all.some((s) => s.busy);
  return (
    <SettingsPageContext.Provider value={value}>
      <div className={className}>{children}</div>
      {editable && (
        <PageSave>
          {outcome === 'failed' && <ErrorAlert testId="page-save-error">{t('settingsPage.notSaved')}</ErrorAlert>}
          <p role="status" className="text-sm text-fg empty:hidden" data-testid="page-saved">{outcome === 'saved' && !dirty ? t('settingsPage.saved') : null}</p>
          <button type="button" className={primaryButtonClass} disabled={busy || !dirty} onClick={() => void saveAll()} data-testid="page-save">
            {busy ? t('settingsPage.saving') : t('settingsPage.save')}
          </button>
        </PageSave>
      )}
    </SettingsPageContext.Provider>
  );
}

interface SettingsFormProps {
  /** Names the section: its drafts (useDraft) are kept under it */
  id: string;
  /** Differs from what is saved */
  dirty: boolean;
  busy?: boolean;
  /** Whether this admin may change it; a page with no section to change has no Save */
  canSave?: boolean;
  onSave: () => Promise<SectionSaveResult>;
  noValidate?: boolean;
  className?: string;
  testId?: string;
  children: ReactNode;
}

/** A section's fields. Enter in a field saves the page, like its Save. */
export function SettingsForm({ id, dirty, busy = false, canSave = true, onSave, noValidate = true, className = 'space-y-4', testId, children }: SettingsFormProps) {
  const page = useContext(SettingsPageContext);
  if (!page) throw new Error(`[settings-page] The section ${id} rendered outside a SettingsPage`);
  const store = useDraftStore();
  const form = useRef<HTMLFormElement>(null);
  const save = useRef(onSave);
  save.current = onSave;
  const dirtyNow = useRef(dirty);
  dirtyNow.current = dirty && canSave;
  const { report, handles, tab } = page;

  useEffect(() => {
    handles.set(id, { form: () => form.current, save: () => save.current() });
    return () => {
      handles.delete(id);
      report(id, null);
      // Without changes there is nothing to keep: the tab opens again with the saved values
      if (store && !dirtyNow.current) dropDrafts(store.values, id);
    };
  }, [id, handles, report, store]);

  useEffect(() => {
    report(id, { dirty, busy, canSave });
    if (tab) store?.mark(tab, id, dirty && canSave);
  }, [id, dirty, busy, canSave, report, store, tab]);

  function submit(event: FormEvent) {
    event.preventDefault();
    void page!.saveAll();
  }

  return (
    <form ref={form} onSubmit={submit} className={className} noValidate={noValidate} data-testid={testId} data-settings-section={id}>
      {/* A form with several fields submits on Enter only when it has a submit button. First, so the last field keeps no list spacing below it */}
      <input type="submit" hidden aria-hidden="true" tabIndex={-1} />
      {children}
    </form>
  );
}
