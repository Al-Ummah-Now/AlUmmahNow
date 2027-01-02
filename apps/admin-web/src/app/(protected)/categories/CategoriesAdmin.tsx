'use client';

/**
 * The Categories editor: the list in display order (move up/down, Alt+↑/↓ on a
 * row), add, rename (en + ar) and the AI hint inline, retire/restore with an
 * Undo toast (owner decision: undo, not confirm, for reversible changes), and
 * the latest changes. Read-only without videos:categories.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { FailedNote } from '@/components/audit/FailedNote';
import { useRouter } from 'next/navigation';
import { slugFromLabel } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber, type MessageKey } from '@/i18n/translate';
import { ErrorAlert, cardClass, fieldClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { createVideoCategory, reorderVideoCategories, updateVideoCategory } from '@/lib/api/categories';
import type { VideoCategoryAdminList, VideoCategoryAdminView, VideoCategoryHistoryEntry } from '@/lib/api/category-types';
import { reportError } from '@/lib/errors/reporter';
import { UserName } from '@/components/audit/UserName';
import { LocalizedFieldPair, MissingLanguageBadge } from '@/components/localized/LocalizedFieldPair';
import { TranslateMissing, type ReviewedItem } from '@/components/localized/TranslateMissing';
import { missingItems } from '@/lib/localized';

import { LocalTime } from '@/components/LocalTime';
import { Sep } from '@/components/Sep';
import { Switch } from '@/components/Switch';
import { EditorDialog, FormDialog, PageSave, RelatedSettings, SETTING_SECTION_CLASS, settingAnchorId } from '@/components/settings';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
type Fields = Partial<Record<'value' | 'labelEn' | 'labelAr' | 'hint', string>>;
type Result = { ok: true } | { ok: false; status: number; error: string; code?: string; fields?: Record<string, string> };

const smallButton = 'inline-flex items-center justify-center min-h-11 min-w-11 px-3 rounded border border-border bg-surface-2 hover:bg-surface-hover text-fg text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-focus aun-disabled-secondary disabled:cursor-not-allowed';

export function CategoriesAdmin({ initial, history }: { initial: VideoCategoryAdminList; history: VideoCategoryHistoryEntry[] }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const undoable = useUndoableAction();
  const [categories, setCategories] = useState(initial.categories);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [announce, setAnnounce] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const canManage = initial.canManage;
  const nameOf = (c: VideoCategoryAdminView) => (locale === 'ar' ? c.label.ar : c.label.en);
  // Legacy rows missing a language (saving needs both since the categories API began, so this is a safety net)
  const missing = useMemo(() => missingItems(categories, (c) => c.value, (c) => ({ label: c.label })), [categories]);

  async function saveTranslations(reviewed: ReviewedItem[]): Promise<{ saved: string[] }> {
    const saved: string[] = [];
    for (const item of reviewed) {
      const c = categories.find((x) => x.value === item.rowId);
      if (!c) continue;
      const label = { ...c.label, [item.to]: item.text.trim() };
      const r = await updateVideoCategory(c.value, { labelEn: label.en, labelAr: label.ar });
      if (r.ok) {
        saved.push(item.key);
        setCategories((list) => list.map((x) => (x.value === c.value ? { ...x, label: r.data.category.label } : x)));
      } else if (r.status >= 500) reportError(new Error(r.error), { shown: true, status: r.status, extra: { action: 'translate-missing' } });
    }
    if (saved.length) router.refresh();
    return { saved };
  }

  const failMessage = (r: Extract<Result, { ok: false }>): string => {
    const known: Record<string, MessageKey> = {
      exists: 'videoCategories.errors.exists',
      last_active: 'videoCategories.errors.lastActive',
      too_many: 'videoCategories.errors.tooMany',
      relabel_not_queued: 'videoCategories.errors.tryAgain',
      forbidden: 'videoCategories.errors.forbidden',
    };
    return t(r.code && known[r.code] ? known[r.code]! : 'videoCategories.errors.failed');
  };

  async function guarded(key: string, fn: () => Promise<Result>, onOk?: () => void): Promise<boolean> {
    setBusy(key);
    setError('');
    try {
      const r = await fn();
      if (!r.ok) {
        setError(failMessage(r));
        if (r.status >= 500) reportError(new Error(r.error), { shown: true, status: r.status, extra: { action: key } });
        return false;
      }
      onOk?.();
      router.refresh();
      return true;
    } catch (e) {
      reportError(e, { shown: true, extra: { action: key } });
      setError(t('videoCategories.errors.failed'));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function move(index: number, delta: -1 | 1) {
    const to = index + delta;
    if (to < 0 || to >= categories.length) return;
    const next = [...categories];
    const [item] = next.splice(index, 1);
    next.splice(to, 0, item!);
    const previous = categories;
    setCategories(next);
    const ok = await guarded(`move:${item!.value}`, () => reorderVideoCategories(next.map((c) => c.value)) as Promise<Result>);
    if (ok) {
      setAnnounce(t('videoCategories.moved', { name: nameOf(item!), position: formatNumber(to + 1, locale), total: formatNumber(next.length, locale) }));
      // Keep the focus on the moved row's same button
      requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-testid="category-move-${delta < 0 ? 'up' : 'down'}-${item!.value}"]`)?.focus());
    } else {
      setCategories(previous);
    }
  }

  async function setRetired(c: VideoCategoryAdminView, retired: boolean) {
    const apply = (value: boolean) => setCategories((list) => list.map((x) => (x.value === c.value ? { ...x, retired: value } : x)));
    await guarded(`retire:${c.value}`, async () => {
      const r = (await undoable.run({
        action: () => updateVideoCategory(c.value, { retired }),
        undo: async () => {
          const back = await updateVideoCategory(c.value, { retired: !retired });
          if (back.ok) {
            apply(!retired);
            router.refresh();
          }
          return back;
        },
        message: t(retired ? 'videoCategories.retiredToast' : 'videoCategories.restoredToast', { name: nameOf(c) }),
      })) as Result;
      if (r.ok) apply(retired);
      return r;
    });
  }

  return (
    <div className="space-y-6">
      <p className="sr-only" role="status" aria-live="polite" data-testid="categories-announce">{announce}</p>
      {error && <ErrorAlert testId="categories-error">{error}</ErrorAlert>}
      {!canManage && <p className="text-fg-muted" data-testid="categories-read-only">{t('videoCategories.readOnly')}</p>}

      {canManage && (
        <div>
          <FormDialog label={t('videoCategories.addTitle')} title={t('videoCategories.addTitle')} testId="category-add" buttonClassName={primaryButtonClass} wide>
            {(close) => (
              <AddCategory
                limits={initial.limits}
                existing={categories.map((c) => c.value)}
                onAdded={(c) => {
                  setCategories((list) => [...list, c]);
                  setAnnounce(t('videoCategories.added', { name: nameOf(c) }));
                  close();
                }}
              />
            )}
          </FormDialog>
        </div>
      )}

      <HelpCard help="categories.list" id={settingAnchorId('categories-list')} className={`${cardClass} ${SETTING_SECTION_CLASS}`} aria-labelledby="categories-list-title">
        <h2 id="categories-list-title" className="text-xl font-semibold text-fg">{t('videoCategories.listTitle')}</h2>
        <p className="text-sm text-fg-muted mt-1">{t('videoCategories.listHint')}</p>
        {canManage && missing.length > 0 && (
          <div className="mt-3">
            <TranslateMissing
              items={missing}
              feature="categories"
              rowLabel={(value) => { const c = categories.find((x) => x.value === value); return c ? nameOf(c) || c.value : value; }}
              fieldLabel={() => t('videoCategories.namePair')}
              onSave={saveTranslations}
            />
          </div>
        )}
        <ol className="mt-4 space-y-2" data-testid="categories-list">
          {categories.map((c, i) => (
            <li
              key={c.value}
              className={`border border-border rounded p-3 ${c.retired ? 'bg-surface-2' : ''}`}
              data-testid="category-row"
              data-value={c.value}
              data-retired={c.retired ? 'true' : 'false'}
              onKeyDown={(e) => {
                if (!canManage || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
                const target = e.target as HTMLElement;
                if (target.closest('input, textarea, select')) return;
                e.preventDefault();
                void move(i, e.key === 'ArrowUp' ? -1 : 1);
              }}
            >
              {editing === c.value && (
                <EditorDialog title={t('videoCategories.editNamed', { name: nameOf(c) })} testId="category-edit" wide onClose={() => setEditing(null)}>
                  <EditCategory category={c} limits={initial.limits} onDone={(next) => { if (next) setCategories((list) => list.map((x) => (x.value === next.value ? { ...x, ...next } : x))); setEditing(null); }} />
                </EditorDialog>
              )}
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-fg-muted text-sm tabular-nums w-8 text-center" aria-hidden="true">{formatNumber(i + 1, locale)}</span>
                  <div className="flex-1 min-w-48">
                    <p className="font-medium text-fg">
                      <span lang="en" dir="ltr">{c.label.en}</span>
                      <span className="text-fg-muted" aria-hidden="true"><Sep /></span>
                      <span lang="ar" dir="rtl">{c.label.ar}</span>
                      {' '}
                      <MissingLanguageBadge pairs={[c.label]} />
                      {c.kids && <Tip help="categories.kids" className="ms-1 rounded bg-chip-reviewing-bg px-1.5 py-0.5 text-xs font-medium text-chip-reviewing-fg" data-testid="category-kids-chip">{t('videoCategories.kidsTag')}</Tip>}
                    </p>
                    <p className="text-xs text-fg-muted mt-0.5">
                      <code dir="ltr" className="font-mono">{c.value}</code>
                      <Sep />
                      {t('videoCategories.videoCount', { count: formatNumber(c.videoCount, locale) })}
                      {c.retired && (
                        <>
                          <Sep />
                          <span className="font-medium text-warning-fg" data-testid="category-retired-chip">{t('videoCategories.retiredTag')}</span>
                        </>
                      )}
                    </p>
                  </div>
                  {canManage && (
                    <div className="flex flex-wrap gap-2">
                      <button type="button" className={smallButton} disabled={i === 0 || !!busy} onClick={() => move(i, -1)} aria-label={t('videoCategories.moveUp', { name: nameOf(c) })} data-testid={`category-move-up-${c.value}`}>
                        <span aria-hidden="true">↑</span>
                      </button>
                      <button type="button" className={smallButton} disabled={i === categories.length - 1 || !!busy} onClick={() => move(i, 1)} aria-label={t('videoCategories.moveDown', { name: nameOf(c) })} data-testid={`category-move-down-${c.value}`}>
                        <span aria-hidden="true">↓</span>
                      </button>
                      <button type="button" className={smallButton} disabled={!!busy} onClick={() => setEditing(c.value)} aria-label={t('videoCategories.editNamed', { name: nameOf(c) })} data-testid={`category-edit-${c.value}`}>
                        {t('videoCategories.edit')}
                      </button>
                      <button type="button" className={smallButton} disabled={!!busy} onClick={() => setRetired(c, !c.retired)} aria-label={t(c.retired ? 'videoCategories.restoreNamed' : 'videoCategories.retireNamed', { name: nameOf(c) })} data-testid={`category-${c.retired ? 'restore' : 'retire'}-${c.value}`}>
                        {t(c.retired ? 'videoCategories.restore' : 'videoCategories.retire')}
                      </button>
                    </div>
                  )}
                </div>
            </li>
          ))}
        </ol>
        <RelatedSettings settingId="categories-list" />
      </HelpCard>

      <History entries={history} categories={categories} />
    </div>
  );
}

/** The For kids switch of the add and edit forms; `note` says what a change of it does. */
function KidsSwitch({ checked, onChange, note, disabled, testId }: { checked: boolean; onChange: (next: boolean) => void; note?: string; disabled: boolean; testId: string }) {
  const { t } = useLanguage();
  return (
    <div className="md:col-span-2">
      <Switch label={t('videoCategories.kids')} help={t('videoCategories.kidsHint')} checked={checked} disabled={disabled} onChange={onChange} testId={testId} />
      {note && <p role="status" className="mt-1 ps-14 text-sm text-fg" data-testid={`${testId}-note`}>{note}</p>}
    </div>
  );
}

/** Asked once, when the name is plainly about children and the switch is off. Either answer saves; the switch is never set for them. */
function KidsQuestion({ busy, onAnswer, testId }: { busy: boolean; onAnswer: (kids: boolean) => void; testId: string }) {
  const { t } = useLanguage();
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    // On a phone the form is longer than the screen: show the answers too, not just the heading.
    box.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  return (
    <div ref={box} role="group" aria-labelledby={`${id}-title`} aria-describedby={`${id}-body`} className="scroll-mb-6 space-y-3 rounded border border-border bg-surface-2 p-4" data-help-exempt="a question inside the form's dialog" data-testid={testId}>
      <h3 ref={heading} tabIndex={-1} id={`${id}-title`} className="font-semibold text-fg focus:outline-none">{t('videoCategories.kidsAskTitle')}</h3>
      <p id={`${id}-body`} className="text-sm text-fg">{t('videoCategories.kidsAskBody')}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={primaryButtonClass} disabled={busy} onClick={() => onAnswer(true)} data-testid={`${testId}-yes`}>{t('videoCategories.kidsAskYes')}</button>
        <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => onAnswer(false)} data-testid={`${testId}-no`}>{t('videoCategories.kidsAskNo')}</button>
      </div>
    </div>
  );
}

function AddCategory({ limits, existing, onAdded }: { limits: VideoCategoryAdminList['limits']; existing: string[]; onAdded: (c: VideoCategoryAdminView) => void }) {
  const { t } = useLanguage();
  const router = useRouter();
  const id = useId();
  const [labelEn, setLabelEn] = useState('');
  const [labelAr, setLabelAr] = useState('');
  const [value, setValue] = useState('');
  const [valueTouched, setValueTouched] = useState(false);
  const [hint, setHint] = useState('');
  const [kids, setKids] = useState(false);
  const [asking, setAsking] = useState(false);
  const [fields, setFields] = useState<Fields>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const slug = valueTouched ? value : slugFromLabel(labelEn);

  /** `answer`: what the admin said when asked whether a category named for children is for kids */
  async function submit(answer?: boolean) {
    setError('');
    setAsking(false);
    const local: Fields = {};
    if (!labelEn.trim()) local.labelEn = 'required';
    if (!labelAr.trim()) local.labelAr = 'required';
    if (!/^[a-z][a-z0-9_]{1,39}$/.test(slug)) local.value = 'invalid_slug';
    else if (existing.includes(slug)) local.value = 'exists';
    setFields(local);
    if (Object.keys(local).length) return;
    setBusy(true);
    try {
      const r = await createVideoCategory({ value: slug, labelEn, labelAr, ...(hint.trim() ? { hint } : {}), kids: answer ?? kids, ...(answer === false ? { kidsAnswered: true } : {}) });
      if (!r.ok) {
        if (r.code === 'kids_question') {
          setAsking(true);
          return;
        }
        setFields((r.fields ?? {}) as Fields);
        setError(r.code === 'exists' ? t('videoCategories.errors.exists') : r.code === 'too_many' ? t('videoCategories.errors.tooMany') : t('videoCategories.errors.failed'));
        if (r.status >= 500) reportError(new Error(r.error), { shown: true, status: r.status, extra: { action: 'create' } });
        return;
      }
      onAdded(r.data.category);
      router.refresh();
    } catch (e2) {
      reportError(e2, { shown: true, extra: { action: 'create' } });
      setError(t('videoCategories.errors.failed'));
    } finally {
      setBusy(false);
    }
  }

  const fieldError = (name: keyof Fields) => fields[name] && (
    <span id={`${id}-${name}-error`} className="text-sm text-danger-fg" data-testid={`category-add-${name}-error`}>
      {t(`videoCategories.fieldErrors.${fields[name]}` as MessageKey)}
    </span>
  );
  const described = (name: keyof Fields, help?: string) => [fields[name] ? `${id}-${name}-error` : '', help ?? ''].filter(Boolean).join(' ') || undefined;

  return (
    <HelpCard as="form" help="categories.add" onSubmit={(e) => { e.preventDefault(); void submit(); }} noValidate className="grid gap-4 md:grid-cols-2" aria-label={t('videoCategories.addTitle')} data-testid="category-add-form">
        <div className="md:col-span-2">
          <LocalizedFieldPair
            id={`${id}-label`}
            label={t('videoCategories.label')}
            field="categories.label"
            value={{ en: labelEn, ar: labelAr }}
            onChange={(v) => {
              setLabelEn(v.en);
              setLabelAr(v.ar);
            }}
            errors={{
              en: fields.labelEn ? t(`videoCategories.fieldErrors.${fields.labelEn}` as MessageKey) : undefined,
              ar: fields.labelAr ? t(`videoCategories.fieldErrors.${fields.labelAr}` as MessageKey) : undefined,
            }}
            maxLength={limits.label}
            required
            disabled={busy}
            testId="category-add-label"
            inputTestIds={{ en: 'category-add-label-en', ar: 'category-add-label-ar' }}
          />
        </div>
        <label className="flex flex-col gap-1 text-sm text-fg">
          {t('videoCategories.value')}
          <input
            dir="ltr"
            className={`${fieldClass} font-mono`}
            value={slug}
            maxLength={40}
            onChange={(e) => { setValueTouched(true); setValue(e.target.value.toLowerCase()); }}
            aria-invalid={!!fields.value}
            aria-describedby={described('value', `${id}-value-help`)}
            data-testid="category-add-value"
          />
          <span id={`${id}-value-help`} className="text-xs text-fg-muted">{t('videoCategories.valueHelp')}</span>
          {fieldError('value')}
        </label>
        <label className="flex flex-col gap-1 text-sm text-fg md:col-span-2">
          {t('videoCategories.hint')}
          <textarea className={fieldClass} rows={2} value={hint} maxLength={limits.hint} onChange={(e) => setHint(e.target.value)} aria-describedby={described('hint', `${id}-hint-help`)} data-testid="category-add-hint" />
          <span id={`${id}-hint-help`} className="text-xs text-fg-muted">{t('videoCategories.hintHelp')}</span>
          {fieldError('hint')}
        </label>
        <KidsSwitch checked={kids} onChange={(next) => { setKids(next); setAsking(false); }} disabled={busy} testId="category-add-kids" />
        <PageSave className="md:col-span-2">
          {error && <ErrorAlert testId="category-add-error">{error}</ErrorAlert>}
          {asking ? <KidsQuestion busy={busy} testId="category-add-kids-question" onAnswer={(answer) => { setKids(answer); void submit(answer); }} /> : (
            <button type="submit" className={primaryButtonClass} disabled={busy} data-testid="category-add-submit">
              {busy ? t('videoCategories.saving') : t('videoCategories.add')}
            </button>
          )}
        </PageSave>
    </HelpCard>
  );
}

function EditCategory({ category, limits, onDone }: { category: VideoCategoryAdminView; limits: VideoCategoryAdminList['limits']; onDone: (next: Partial<VideoCategoryAdminView> & { value: string } | null) => void }) {
  const { t } = useLanguage();
  const router = useRouter();
  const id = useId();
  const [labelEn, setLabelEn] = useState(category.label.en);
  const [labelAr, setLabelAr] = useState(category.label.ar);
  const [hint, setHint] = useState(category.hint);
  const [kids, setKids] = useState(category.kids);
  const [asking, setAsking] = useState(false);
  const [fields, setFields] = useState<Fields>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function save(answer?: boolean) {
    setAsking(false);
    const local: Fields = {};
    if (!labelEn.trim()) local.labelEn = 'required';
    if (!labelAr.trim()) local.labelAr = 'required';
    setFields(local);
    if (Object.keys(local).length) return;
    setBusy(true);
    setError('');
    try {
      const r = await updateVideoCategory(category.value, { labelEn, labelAr, hint, kids: answer ?? kids, ...(answer === false ? { kidsAnswered: true } : {}) });
      if (!r.ok) {
        if (r.code === 'kids_question') {
          setAsking(true);
          return;
        }
        setFields((r.fields ?? {}) as Fields);
        setError(t(r.code === 'relabel_not_queued' ? 'videoCategories.errors.tryAgain' : r.code === 'kids_not_queued' ? 'videoCategories.errors.kidsNotQueued' : 'videoCategories.errors.failed'));
        if (r.status >= 500) reportError(new Error(r.error), { shown: true, status: r.status, extra: { action: 'update' } });
        return;
      }
      onDone({ value: category.value, label: r.data.category.label, hint: r.data.category.hint, kids: r.data.category.kids });
      router.refresh();
    } catch (e2) {
      reportError(e2, { shown: true, extra: { action: 'update' } });
      setError(t('videoCategories.errors.failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => { e.preventDefault(); void save(); }} noValidate className="grid gap-3 md:grid-cols-2" data-testid={`category-edit-form-${category.value}`} aria-label={t('videoCategories.editNamed', { name: category.label.en })}>
      <div className="md:col-span-2">
        <LocalizedFieldPair
          id={`${id}-edit-label`}
          label={t('videoCategories.label')}
          field="categories.label"
          value={{ en: labelEn, ar: labelAr }}
          onChange={(v) => {
            setLabelEn(v.en);
            setLabelAr(v.ar);
          }}
          errors={{
            en: fields.labelEn ? t(`videoCategories.fieldErrors.${fields.labelEn}` as MessageKey) : undefined,
            ar: fields.labelAr ? t(`videoCategories.fieldErrors.${fields.labelAr}` as MessageKey) : undefined,
          }}
          maxLength={limits.label}
          required
          autoFocus
          disabled={busy}
          testId="category-edit-label"
          inputTestIds={{ en: 'category-edit-label-en', ar: 'category-edit-label-ar' }}
        />
      </div>
      <label className="flex flex-col gap-1 text-sm text-fg md:col-span-2">
        {t('videoCategories.hint')}
        <textarea className={fieldClass} rows={2} value={hint} maxLength={limits.hint} onChange={(e) => setHint(e.target.value)} data-testid="category-edit-hint" />
      </label>
      <KidsSwitch checked={kids} onChange={(next) => { setKids(next); setAsking(false); }} disabled={busy} note={kids === category.kids ? undefined : t(kids ? 'videoCategories.kidsOnNote' : 'videoCategories.kidsOffNote')} testId="category-edit-kids" />
      <p className="text-xs text-fg-muted md:col-span-2">
        {t('videoCategories.valueFixed')} <code dir="ltr" className="font-mono">{category.value}</code>
      </p>
      <PageSave className="md:col-span-2">
        {error && <ErrorAlert testId="category-edit-error">{error}</ErrorAlert>}
        {asking ? <KidsQuestion busy={busy} testId="category-edit-kids-question" onAnswer={(answer) => { setKids(answer); void save(answer); }} /> : (
          <button type="submit" className={primaryButtonClass} disabled={busy} data-testid="category-edit-save">{busy ? t('videoCategories.saving') : t('videoCategories.save')}</button>
        )}
      </PageSave>
    </form>
  );
}

function History({ entries, categories }: { entries: VideoCategoryHistoryEntry[]; categories: VideoCategoryAdminView[] }) {
  const { t, locale } = useLanguage();
  const names = useMemo(() => new Map(categories.map((c) => [c.value, locale === 'ar' ? c.label.ar : c.label.en])), [categories, locale]);
  return (
    <HelpCard help="categories.history" className={cardClass} aria-labelledby="categories-history-title">
      <h2 id="categories-history-title" className="text-xl font-semibold text-fg">{t('videoCategories.historyTitle')}</h2>
      {entries.length === 0 ? (
        <p className="text-fg-muted mt-2" data-testid="categories-history-empty">{t('videoCategories.historyEmpty')}</p>
      ) : (
        <ul className="mt-3 space-y-2 text-sm" data-testid="categories-history">
          {entries.map((e) => (
            <li key={e.id} className="flex flex-wrap gap-x-2 text-fg" data-testid="categories-history-row" data-action={e.change.action}>
              <span className="font-medium">{t(`videoCategories.actions.${e.change.action}` as MessageKey)}</span>
              {e.value !== '*order' && <span>{names.get(e.value) ?? e.value}</span>}
              {typeof e.change.details?.kids === 'boolean' && (e.change.action !== 'create' || e.change.details.kids) && (
                <span className="text-fg-muted" data-testid="categories-history-kids"><Sep />{t(e.change.action === 'create' ? 'videoCategories.kidsAdded' : e.change.details.kids ? 'videoCategories.kidsTurnedOn' : 'videoCategories.kidsTurnedOff')}</span>
              )}
              <span className="text-fg-muted"><Sep />{e.actorName || <UserName id={e.actorId} showEmail={false} />}<Sep /><LocalTime value={e.createdAt} withTime /></span>
              <FailedNote failed={e.change.details?.failed} />
            </li>
          ))}
        </ul>
      )}
    </HelpCard>
  );
}
