'use client';

/**
 * Discovery › Featured video (wiki AUN-FEED-RANKING §3–§4, rollout phase 1; FR-D F1–F12): per
 * surface (Home, Explore) the Manual/Automatic switch, what guests and signed-in viewers see right
 * now in English and Arabic (with the "Automatic is showing" warning when no pin applies), the pins
 * (audience, language, schedule, priority, note; Live · Scheduled · Expired · Unavailable) and the
 * "Never feature automatically" list. Removals use Undo (owner decision: undo, not confirm);
 * a removed pin stays restorable for 30 days. Read-only without discovery:manage.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  DISCOVERY_NOTE_MAX,
  FEATURED_AUDIENCES,
  FEATURED_LANGUAGES,
  FEATURED_PRIORITY_DEFAULT,
  FEATURED_PRIORITY_MAX,
  FEATURED_PRIORITY_MIN,
  FEATURED_SURFACES,
  type FeaturedAdminState,
  type FeaturedAudience,
  type FeaturedLanguage,
  type FeaturedMode,
  type FeaturedNeverView,
  type FeaturedPinView,
  type FeaturedPreviewCell,
  type FeaturedSurface,
} from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatDate, formatNumber, type MessageKey } from '@/i18n/translate';
import { cardClass, fieldClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { Autocomplete } from '@/components/search/Autocomplete';
import { DateTimeField } from '@/components/DateField';
import { Select } from '@/components/select/Select';
import { NumberField } from '@/components/forms/NumberField';
import { reportError } from '@/lib/errors/reporter';
import {
  addFeaturedNever,
  addFeaturedPin,
  previewFeatured,
  removeFeaturedNever,
  removeFeaturedPin,
  restoreFeaturedPin,
  setFeaturedMode,
  updateFeaturedPin,
  type DiscoveryResult,
} from '@/lib/api/discovery';

import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
const smallButton =
  'inline-flex items-center justify-center min-h-11 min-w-11 px-3 rounded border border-border bg-surface-2 hover:bg-surface-hover text-fg text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 disabled:cursor-not-allowed';
const chip = 'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium';
const KNOWN_ERRORS = ['forbidden', 'invalid_target', 'target_not_found', 'invalid_window', 'invalid_note', 'not_published', 'already_never', 'invalid_priority'];

type Fail = Extract<DiscoveryResult<unknown>, { ok: false }>;

const clampPriority = (value: string) => Math.max(FEATURED_PRIORITY_MIN, Math.min(FEATURED_PRIORITY_MAX, Math.trunc(Number(value)) || FEATURED_PRIORITY_DEFAULT));
const toInstant = (local: string) => (local ? new Date(local).toISOString() : null);
const toLocal = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const STATE_CLASS: Record<FeaturedPinView['state'], string> = {
  live: 'bg-chip-resolved-bg text-chip-resolved-fg',
  scheduled: 'bg-chip-reviewing-bg text-chip-reviewing-fg',
  expired: 'bg-chip-dismissed-bg text-chip-dismissed-fg',
  unavailable: 'bg-chip-pending-bg text-chip-pending-fg',
};

interface Props {
  initial: FeaturedAdminState;
  canManage: boolean;
  onError: (message: string) => void;
  onNotice: (message: string) => void;
}

export function FeaturedSection({ initial, canManage, onError, onNotice }: Props) {
  const { t } = useLanguage();
  const id = useId();
  const [surface, setSurface] = useState<FeaturedSurface>('home');
  const [modes, setModes] = useState(initial.modes);
  const [pins, setPins] = useState(initial.pins);
  const [never, setNever] = useState(initial.never);
  const [previewKey, setPreviewKey] = useState(0);
  const refreshPreview = useCallback(() => setPreviewKey((n) => n + 1), []);
  const surfaceName = (s: FeaturedSurface) => t(`discovery.featured.surface.${s}` as MessageKey);

  return (
    <HelpCard help="discovery.featured" className={cardClass} aria-labelledby={`${id}-title`} data-testid="featured">
      <h2 id={`${id}-title`} className="text-xl font-semibold text-fg">{t('discovery.featured.title')}</h2>
      <p className="text-sm text-fg-muted mt-1">{t('discovery.featured.hint')}</p>

      <div role="tablist" aria-label={t('discovery.featured.surfaces')} className="mt-4 flex gap-2" data-testid="featured-surfaces">
        {FEATURED_SURFACES.map((s) => (
          <button
            key={s}
            type="button"
            role="tab"
            id={`${id}-tab-${s}`}
            aria-selected={surface === s}
            aria-controls={`${id}-panel`}
            onClick={() => setSurface(s)}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
              e.preventDefault();
              const next = FEATURED_SURFACES[(FEATURED_SURFACES.indexOf(s) + 1) % FEATURED_SURFACES.length]!;
              setSurface(next);
              requestAnimationFrame(() => document.getElementById(`${id}-tab-${next}`)?.focus());
            }}
            tabIndex={surface === s ? 0 : -1}
            className={`${smallButton} aria-selected:border-accent aria-selected:bg-accent aria-selected:text-on-accent aria-selected:hover:bg-accent`}
            data-testid={`featured-surface-${s}`}
          >
            {surfaceName(s)}
          </button>
        ))}
      </div>

      <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-tab-${surface}`} className="mt-5 space-y-6">
        <ModeSwitch
          surface={surface}
          mode={modes[surface]}
          canManage={canManage}
          onSaved={(mode) => {
            setModes((m) => ({ ...m, [surface]: mode }));
            onNotice(t('discovery.featured.modeSaved', { surface: surfaceName(surface), mode: t(`discovery.featured.modes.${mode}` as MessageKey) }));
            refreshPreview();
          }}
          onError={onError}
        />
        <ShowingNow key={`${surface}-${previewKey}`} surface={surface} onRefresh={refreshPreview} />
        <Pins
          surface={surface}
          pins={pins.filter((p) => p.surface === surface)}
          setPins={setPins}
          canManage={canManage}
          onModeManual={() => setModes((m) => ({ ...m, [surface]: 'manual' }))}
          onChanged={refreshPreview}
          onError={onError}
          onNotice={onNotice}
        />
      </div>

      <NeverList never={never} setNever={setNever} canManage={canManage} onChanged={refreshPreview} onError={onError} onNotice={onNotice} />
    </HelpCard>
  );
}

function useFail() {
  const { t } = useLanguage();
  return (r: Fail) => t((r.code && KNOWN_ERRORS.includes(r.code) ? `discovery.errors.${r.code}` : 'discovery.errors.failed') as MessageKey);
}

function useName() {
  const { t, locale } = useLanguage();
  return (item: { title: string | null; titleLocalized?: { en?: string; ar?: string } | null }) =>
    item.titleLocalized?.[locale]?.trim() || item.title?.trim() || t('discovery.pins.missing');
}

function Thumb({ src, className = 'h-12 w-20' }: { src?: string | null; className?: string }) {
  return src ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt="" className={`${className} shrink-0 rounded object-cover`} />
  ) : (
    <span className={`${className} shrink-0 rounded bg-surface-2`} aria-hidden="true" />
  );
}

function ModeSwitch({ surface, mode, canManage, onSaved, onError }: { surface: FeaturedSurface; mode: FeaturedMode; canManage: boolean; onSaved: (mode: FeaturedMode) => void; onError: (m: string) => void }) {
  const { t } = useLanguage();
  const id = useId();
  const fail = useFail();
  const [busy, setBusy] = useState(false);

  async function choose(next: FeaturedMode) {
    if (next === mode) return;
    setBusy(true);
    onError('');
    try {
      const r = await setFeaturedMode(surface, next);
      if (!r.ok) {
        onError(fail(r));
        if (r.status >= 500) reportError(new Error(r.error), { shown: true, status: r.status, extra: { action: 'featured-mode' } });
        return;
      }
      onSaved(next);
    } catch (e) {
      reportError(e, { shown: true, extra: { action: 'featured-mode' } });
      onError(t('discovery.errors.failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset className="flex flex-col gap-2" data-testid="featured-mode" data-mode={mode}>
      <legend className="text-base font-semibold text-fg mb-1">{t('discovery.featured.mode')}</legend>
      <div className="flex flex-wrap gap-2">
        {(['automatic', 'manual'] as const).map((m) => (
          <label key={m} className={`${smallButton} ${canManage ? 'cursor-pointer' : ''} has-[:checked]:border-accent has-[:checked]:bg-accent has-[:checked]:text-on-accent`}>
            <input
              type="radio"
              name={`${id}-mode`}
              value={m}
              checked={mode === m}
              disabled={!canManage || busy}
              onChange={() => choose(m)}
              className="sr-only"
              aria-describedby={`${id}-help`}
              data-testid={`featured-mode-${m}`}
            />
            {t(`discovery.featured.modes.${m}` as MessageKey)}
          </label>
        ))}
      </div>
      <p id={`${id}-help`} className="text-sm text-fg-muted">{t(`discovery.featured.modeHelp.${mode}` as MessageKey)}</p>
    </fieldset>
  );
}

function ShowingNow({ surface, onRefresh }: { surface: FeaturedSurface; onRefresh: () => void }) {
  const { t, locale } = useLanguage();
  const id = useId();
  const [cells, setCells] = useState<FeaturedPreviewCell[] | null>(null);
  const [failed, setFailed] = useState(false);
  const surfaceName = t(`discovery.featured.surface.${surface}` as MessageKey);
  const localized = (value: string | undefined, map: Record<string, string> | undefined) => map?.[locale]?.trim() || value || '';

  useEffect(() => {
    let live = true;
    previewFeatured(surface)
      .then((r) => {
        if (!live) return;
        if (r.ok) setCells(r.data.cells);
        else setFailed(true);
      })
      .catch((e) => {
        if (!live) return;
        reportError(e, { shown: true, extra: { action: 'featured-preview' } });
        setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [surface]);

  return (
    <div aria-labelledby={`${id}-title`} role="group" data-testid="featured-now">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3 id={`${id}-title`} className="text-base font-semibold text-fg">{t('discovery.featured.now.title')}</h3>
          <p className="text-sm text-fg-muted">{t('discovery.featured.now.hint', { surface: surfaceName })}</p>
        </div>
        <button type="button" className={smallButton} onClick={onRefresh} data-testid="featured-now-refresh">{t('discovery.featured.now.refresh')}</button>
      </div>
      {failed && <p className="text-sm text-danger-fg mt-3">{t('discovery.errors.failed')}</p>}
      {!cells && !failed && <p className="text-sm text-fg-muted mt-3" role="status">…</p>}
      {cells && (
        <ul className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-4" data-testid="featured-now-cells">
          {cells.map((cell) => {
            const viewer = t(`discovery.featured.now.viewers.${cell.viewer}` as MessageKey);
            const language = t(`discovery.featured.now.languages.${cell.language}` as MessageKey);
            return (
              <li
                key={`${cell.viewer}-${cell.language}`}
                className="min-w-0 rounded-lg border border-border bg-surface-2 overflow-hidden"
                data-testid="featured-now-cell"
                data-viewer={cell.viewer}
                data-language={cell.language}
                data-source={cell.source}
                data-fallback={cell.fallback ? 'true' : 'false'}
              >
                <div className="relative aspect-video bg-surface-hover">
                  {cell.video?.thumbnailUrl && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={cell.video.thumbnailUrl} alt="" className="absolute inset-0 h-full w-full object-cover" loading="lazy" />
                  )}
                </div>
                <div className="p-3 space-y-1">
                  <p className="text-xs font-semibold text-fg-muted">{t('discovery.featured.now.cell', { viewer, language })}</p>
                  {cell.video ? (
                    <>
                      <p className="font-medium text-fg break-words">{localized(cell.video.title, cell.video.titleLocalized)}</p>
                      <p className="text-xs text-fg-muted break-words">{localized(cell.video.channelName, cell.video.channelNameLocalized)}</p>
                    </>
                  ) : (
                    <p className="text-sm text-fg-muted">{t('discovery.featured.now.none')}</p>
                  )}
                  <Tip help="discovery.featured-source" className={`${chip} ${cell.source === 'pin' ? 'bg-accent text-on-accent' : 'bg-surface-hover text-fg-muted'}`}>
                    {t(`discovery.featured.now.sources.${cell.source}` as MessageKey)}
                  </Tip>
                  {cell.fallback && (
                    <p className="text-xs text-warning-fg" data-testid="featured-now-fallback">{t('discovery.featured.now.fallback', { viewer, language })}</p>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

interface PinsProps {
  surface: FeaturedSurface;
  pins: FeaturedPinView[];
  setPins: React.Dispatch<React.SetStateAction<FeaturedPinView[]>>;
  canManage: boolean;
  onModeManual: () => void;
  onChanged: () => void;
  onError: (m: string) => void;
  onNotice: (m: string) => void;
}

function Pins({ surface, pins, setPins, canManage, onModeManual, onChanged, onError, onNotice }: PinsProps) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const undoable = useUndoableAction();
  const fail = useFail();
  const name = useName();
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const surfaceName = t(`discovery.featured.surface.${surface}` as MessageKey);

  async function remove(pin: FeaturedPinView) {
    setBusy(pin.id);
    onError('');
    try {
      const r = await undoable.run({
        action: () => removeFeaturedPin(pin.id),
        undo: async () => {
          const back = await restoreFeaturedPin(pin.id);
          if (back.ok) {
            setPins((list) => [...list, back.data.pin]);
            onChanged();
            router.refresh();
          }
          return back;
        },
        message: t('discovery.featured.pins.removed', { name: name(pin) }),
      });
      if (!r.ok) {
        onError(fail(r));
        if (r.status >= 500) reportError(new Error(r.error), { shown: true, status: r.status, extra: { action: 'featured-unpin' } });
        return;
      }
      setPins((list) => list.filter((p) => p.id !== pin.id));
      onChanged();
      router.refresh();
    } catch (e) {
      reportError(e, { shown: true, extra: { action: 'featured-unpin' } });
      onError(t('discovery.errors.failed'));
    } finally {
      setBusy(null);
    }
  }

  const windowText = (p: FeaturedPinView) => {
    const f = (iso: string) => formatDate(iso, locale, true);
    if (p.startsAt && p.endsAt) return t('discovery.featured.pins.window', { start: f(p.startsAt), end: f(p.endsAt) });
    if (p.startsAt) return t('discovery.featured.pins.from', { start: f(p.startsAt) });
    if (p.endsAt) return t('discovery.featured.pins.until', { end: f(p.endsAt) });
    return null;
  };
  const ordered = [...pins].sort((a, b) => b.priority - a.priority || b.createdAt.localeCompare(a.createdAt));

  return (
    <div data-testid="featured-pins">
      <h3 className="text-base font-semibold text-fg">{t('discovery.featured.pins.title')}</h3>
      {ordered.length === 0 ? (
        <p className="text-fg-muted mt-2" data-testid="featured-pins-empty">{t('discovery.featured.pins.empty', { surface: surfaceName })}</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {ordered.map((p) => (
            <li key={p.id} className="rounded border border-border p-3" data-testid="featured-pin-row" data-pin={p.id} data-state={p.state}>
              {editing === p.id ? (
                <EditPin
                  pin={p}
                  onDone={(next) => {
                    if (next) {
                      setPins((all) => all.map((x) => (x.id === next.id ? next : x)));
                      onNotice(t('discovery.featured.pins.saved'));
                      onChanged();
                    }
                    setEditing(null);
                  }}
                  onError={onError}
                />
              ) : (
                <div className="flex flex-wrap items-start gap-3">
                  <Thumb src={p.thumbnailUrl} />
                  <div className="flex-1 min-w-0 basis-56">
                    <p className="font-medium text-fg break-words">{name(p)}</p>
                    <p className="text-xs text-fg-muted mt-1 flex flex-wrap gap-x-2 gap-y-1 items-center">
                      <Tip help="discovery.featured-pin-state" className={`${chip} ${STATE_CLASS[p.state]}`}>{t(`discovery.featured.pins.states.${p.state}` as MessageKey)}</Tip>
                      <span>{t(`discovery.featured.pins.audiences.${p.audience}` as MessageKey)}</span>
                      <span aria-hidden="true">·</span>
                      <span>{t(`discovery.featured.pins.languages.${p.language}` as MessageKey)}</span>
                      <span aria-hidden="true">·</span>
                      <span>{t('discovery.featured.pins.priorityValue', { priority: formatNumber(p.priority, locale) })}</span>
                      {windowText(p) && <span>{windowText(p)}</span>}
                    </p>
                    {p.state === 'unavailable' && <p className="text-xs text-warning-fg mt-1">{t('discovery.featured.pins.unavailableHelp')}</p>}
                    {p.note && <p className="text-sm text-fg mt-1 break-words">{p.note}</p>}
                  </div>
                  {canManage && (
                    <div className="flex flex-wrap gap-2">
                      <button type="button" className={smallButton} disabled={!!busy} onClick={() => setEditing(p.id)} aria-label={t('discovery.featured.pins.editNamed', { name: name(p) })} data-testid={`featured-pin-edit-${p.id}`}>
                        {t('discovery.featured.pins.edit')}
                      </button>
                      <button type="button" className={smallButton} disabled={!!busy} onClick={() => remove(p)} aria-label={t('discovery.featured.pins.removeNamed', { name: name(p) })} data-testid={`featured-pin-remove-${p.id}`}>
                        {t('discovery.featured.pins.remove')}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {canManage && (
        <AddPin
          key={surface}
          surface={surface}
          onAdded={(pin, mode) => {
            setPins((list) => [...list, pin]);
            if (mode === 'manual') onModeManual();
            onNotice(t(mode === 'manual' && pins.length === 0 ? 'discovery.featured.pins.addedManual' : 'discovery.featured.pins.added', { surface: surfaceName }));
            onChanged();
          }}
          onError={onError}
        />
      )}
    </div>
  );
}

function PinFields({
  audience,
  setAudience,
  language,
  setLanguage,
  priority,
  setPriority,
  startsAt,
  setStartsAt,
  endsAt,
  setEndsAt,
  note,
  setNote,
  errors,
  testPrefix,
}: {
  audience: FeaturedAudience;
  setAudience: (v: FeaturedAudience) => void;
  language: FeaturedLanguage;
  setLanguage: (v: FeaturedLanguage) => void;
  priority: number;
  setPriority: (v: number) => void;
  startsAt: string;
  setStartsAt: (v: string) => void;
  endsAt: string;
  setEndsAt: (v: string) => void;
  note: string;
  setNote: (v: string) => void;
  errors: Record<string, string>;
  testPrefix: string;
}) {
  const { t, locale } = useLanguage();
  const id = useId();
  const err = (field: string) => errors[field] && <span className="text-sm text-danger-fg" data-testid={`${testPrefix}-${field}-error`}>{errors[field]}</span>;
  return (
    <>
      <div className="flex flex-col gap-1 text-sm text-fg">
        <label htmlFor={`${id}-audience`}>{t('discovery.featured.pins.audience')}</label>
        <Select id={`${id}-audience`} className={fieldClass} value={audience} onChange={(e) => setAudience(e.target.value as FeaturedAudience)} data-testid={`${testPrefix}-audience`}>
          {FEATURED_AUDIENCES.map((a) => (
            <option key={a} value={a}>{t(`discovery.featured.pins.audiences.${a}` as MessageKey)}</option>
          ))}
        </Select>
      </div>
      <div className="flex flex-col gap-1 text-sm text-fg">
        <label htmlFor={`${id}-language`}>{t('discovery.featured.pins.language')}</label>
        <Select id={`${id}-language`} className={fieldClass} value={language} onChange={(e) => setLanguage(e.target.value as FeaturedLanguage)} aria-describedby={`${id}-language-help`} data-testid={`${testPrefix}-language`}>
          {FEATURED_LANGUAGES.map((l) => (
            <option key={l} value={l}>{t(`discovery.featured.pins.languages.${l}` as MessageKey)}</option>
          ))}
        </Select>
        <span id={`${id}-language-help`} className="text-xs text-fg-muted">{t('discovery.featured.pins.languageHelp')}</span>
      </div>
      <label className="flex flex-col gap-1 text-sm text-fg">
        {t('discovery.featured.pins.priority')}
        <NumberField
          min={FEATURED_PRIORITY_MIN}
          max={FEATURED_PRIORITY_MAX}
          className={fieldClass}
          value={priority}
          onChange={(e) => setPriority(clampPriority(e.target.value))}
          aria-describedby={`${id}-priority-help`}
          data-testid={`${testPrefix}-priority`}
        />
        <span id={`${id}-priority-help`} className="text-xs text-fg-muted">
          {t('discovery.featured.pins.priorityHelp', { min: formatNumber(FEATURED_PRIORITY_MIN, locale), max: formatNumber(FEATURED_PRIORITY_MAX, locale) })}
        </span>
        {err('priority')}
      </label>
      <label className="flex flex-col gap-1 text-sm text-fg">
        {t('discovery.featured.pins.note')}
        <input className={fieldClass} value={note} maxLength={DISCOVERY_NOTE_MAX} onChange={(e) => setNote(e.target.value)} data-testid={`${testPrefix}-note`} />
        {err('note')}
      </label>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-start`} className="text-sm text-fg">{t('discovery.featured.pins.startsAt')}</label>
        <DateTimeField id={`${id}-start`} value={startsAt} onChange={(v) => setStartsAt(v ?? '')} testId={`${testPrefix}-starts`} />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-end`} className="text-sm text-fg">{t('discovery.featured.pins.endsAt')}</label>
        <DateTimeField id={`${id}-end`} value={endsAt} onChange={(v) => setEndsAt(v ?? '')} testId={`${testPrefix}-ends`} />
        {err('endsAt')}
      </div>
    </>
  );
}

function AddPin({ surface, onAdded, onError }: { surface: FeaturedSurface; onAdded: (pin: FeaturedPinView, mode: FeaturedMode) => void; onError: (m: string) => void }) {
  const { t } = useLanguage();
  const router = useRouter();
  const id = useId();
  const fail = useFail();
  const [video, setVideo] = useState('');
  const [picker, setPicker] = useState(0);
  const [audience, setAudience] = useState<FeaturedAudience>('everyone');
  const [language, setLanguage] = useState<FeaturedLanguage>('any');
  const [priority, setPriority] = useState(FEATURED_PRIORITY_DEFAULT);
  const [startsAt, setStartsAt] = useState('');
  const [endsAt, setEndsAt] = useState('');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    onError('');
    if (!video) {
      setErrors({ video: t('discovery.errors.invalid_target') });
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      const r = await addFeaturedPin({ surface, video, audience, language, priority, startsAt: toInstant(startsAt), endsAt: toInstant(endsAt), note: note.trim() || null });
      if (!r.ok) {
        const message = fail(r);
        const field = Object.keys(r.fields ?? {})[0];
        if (field) setErrors({ [field === 'target' ? 'video' : field]: message });
        else onError(message);
        if (r.status >= 500) reportError(new Error(r.error), { shown: true, status: r.status, extra: { action: 'featured-pin' } });
        return;
      }
      onAdded(r.data.pin, r.data.mode);
      setVideo('');
      setPicker((n) => n + 1);
      setNote('');
      setStartsAt('');
      setEndsAt('');
      router.refresh();
    } catch (e2) {
      reportError(e2, { shown: true, extra: { action: 'featured-pin' } });
      onError(t('discovery.errors.failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <HelpCard as="form" help="discovery.featured-pin-add" onSubmit={submit} noValidate className="mt-4 rounded-lg border border-border bg-surface-2 p-4 grid gap-4 md:grid-cols-2" data-testid="featured-pin-add" aria-labelledby={`${id}-title`}>
      <h4 id={`${id}-title`} className="md:col-span-2 text-base font-semibold text-fg">{t('discovery.featured.pins.addTitle')}</h4>
      <div className="md:col-span-2 flex flex-col gap-1">
        <Autocomplete
          key={`${surface}-${picker}`}
          kind="video"
          mode="pick"
          label={t('discovery.featured.pins.video')}
          hint={t('discovery.featured.pins.videoHelp')}
          placeholder={t('discovery.featured.pins.videoPlaceholder')}
          showIds={false}
          initialResults
          onChange={(value) => setVideo(value)}
          testId="featured-pin-add-video"
        />
        {errors.video && <span className="text-sm text-danger-fg" data-testid="featured-pin-add-video-error">{errors.video}</span>}
      </div>
      <PinFields
        audience={audience}
        setAudience={setAudience}
        language={language}
        setLanguage={setLanguage}
        priority={priority}
        setPriority={setPriority}
        startsAt={startsAt}
        setStartsAt={setStartsAt}
        endsAt={endsAt}
        setEndsAt={setEndsAt}
        note={note}
        setNote={setNote}
        errors={errors}
        testPrefix="featured-pin-add"
      />
      <div className="md:col-span-2">
        <button type="submit" className={primaryButtonClass} disabled={busy} data-testid="featured-pin-add-submit">{t('discovery.featured.pins.add')}</button>
      </div>
    </HelpCard>
  );
}

function EditPin({ pin, onDone, onError }: { pin: FeaturedPinView; onDone: (next: FeaturedPinView | null) => void; onError: (m: string) => void }) {
  const { t } = useLanguage();
  const router = useRouter();
  const fail = useFail();
  const name = useName();
  const [audience, setAudience] = useState(pin.audience);
  const [language, setLanguage] = useState(pin.language);
  const [priority, setPriority] = useState(pin.priority);
  const [startsAt, setStartsAt] = useState(toLocal(pin.startsAt));
  const [endsAt, setEndsAt] = useState(toLocal(pin.endsAt));
  const [note, setNote] = useState(pin.note ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErrors({});
    try {
      const r = await updateFeaturedPin(pin.id, { audience, language, priority, startsAt: toInstant(startsAt), endsAt: toInstant(endsAt), note: note.trim() || null });
      if (!r.ok) {
        const field = Object.keys(r.fields ?? {})[0] ?? 'endsAt';
        setErrors({ [field]: fail(r) });
        if (r.status >= 500) reportError(new Error(r.error), { shown: true, status: r.status, extra: { action: 'featured-pin-edit' } });
        return;
      }
      router.refresh();
      onDone(r.data.pin);
    } catch (e2) {
      reportError(e2, { shown: true, extra: { action: 'featured-pin-edit' } });
      onError(t('discovery.errors.failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-3 md:grid-cols-2" data-testid="featured-pin-edit-form" aria-label={t('discovery.featured.pins.editNamed', { name: name(pin) })}>
      <div className="md:col-span-2 flex items-center gap-3 min-w-0">
        <Thumb src={pin.thumbnailUrl} className="h-10 w-16" />
        <p className="font-medium text-fg break-words min-w-0">{name(pin)}</p>
      </div>
      <PinFields
        audience={audience}
        setAudience={setAudience}
        language={language}
        setLanguage={setLanguage}
        priority={priority}
        setPriority={setPriority}
        startsAt={startsAt}
        setStartsAt={setStartsAt}
        endsAt={endsAt}
        setEndsAt={setEndsAt}
        note={note}
        setNote={setNote}
        errors={errors}
        testPrefix="featured-pin-edit"
      />
      <div className="md:col-span-2 flex gap-2">
        <button type="submit" className={primaryButtonClass} disabled={busy} data-testid="featured-pin-edit-save">{t('discovery.featured.pins.save')}</button>
        <button type="button" className={secondaryButtonClass} onClick={() => onDone(null)} disabled={busy}>{t('discovery.featured.pins.cancel')}</button>
      </div>
    </form>
  );
}

function NeverList({
  never,
  setNever,
  canManage,
  onChanged,
  onError,
  onNotice,
}: {
  never: FeaturedNeverView[];
  setNever: React.Dispatch<React.SetStateAction<FeaturedNeverView[]>>;
  canManage: boolean;
  onChanged: () => void;
  onError: (m: string) => void;
  onNotice: (m: string) => void;
}) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const undoable = useUndoableAction();
  const fail = useFail();
  const name = useName();
  const id = useId();
  const [video, setVideo] = useState('');
  const [picker, setPicker] = useState(0);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState('');

  async function add(e: React.FormEvent) {
    e.preventDefault();
    onError('');
    if (!video) {
      setFieldError(t('discovery.errors.invalid_target'));
      return;
    }
    setFieldError('');
    setBusy('add');
    try {
      const r = await addFeaturedNever({ video, reason: reason.trim() || null });
      if (!r.ok) {
        setFieldError(fail(r));
        if (r.status >= 500) reportError(new Error(r.error), { shown: true, status: r.status, extra: { action: 'featured-never' } });
        return;
      }
      setNever((list) => [r.data.entry, ...list]);
      onNotice(t('discovery.featured.never.added'));
      onChanged();
      setVideo('');
      setReason('');
      setPicker((n) => n + 1);
      router.refresh();
    } catch (e2) {
      reportError(e2, { shown: true, extra: { action: 'featured-never' } });
      onError(t('discovery.errors.failed'));
    } finally {
      setBusy(null);
    }
  }

  async function allow(entry: FeaturedNeverView) {
    setBusy(entry.videoId);
    onError('');
    try {
      const r = await undoable.run({
        action: () => removeFeaturedNever(entry.videoId),
        undo: async () => {
          const back = await addFeaturedNever({ video: entry.videoId, reason: entry.reason });
          if (back.ok) {
            setNever((list) => [back.data.entry, ...list]);
            onChanged();
            router.refresh();
          }
          return back;
        },
        message: t('discovery.featured.never.removed', { name: name(entry) }),
      });
      if (!r.ok) {
        onError(fail(r));
        return;
      }
      setNever((list) => list.filter((x) => x.videoId !== entry.videoId));
      onChanged();
      router.refresh();
    } catch (e2) {
      reportError(e2, { shown: true, extra: { action: 'featured-allow' } });
      onError(t('discovery.errors.failed'));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mt-8 border-t border-border pt-6" aria-labelledby={`${id}-title`} role="group" data-testid="featured-never">
      <h3 id={`${id}-title`} className="text-base font-semibold text-fg">{t('discovery.featured.never.title')}</h3>
      <p className="text-sm text-fg-muted mt-1">{t('discovery.featured.never.hint')}</p>
      {never.length === 0 ? (
        <p className="text-fg-muted mt-3" data-testid="featured-never-empty">{t('discovery.featured.never.empty')}</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {never.map((x) => (
            <li key={x.videoId} className="flex flex-wrap items-center gap-3 rounded border border-border p-3" data-testid="featured-never-row">
              <Thumb src={x.thumbnailUrl} className="h-10 w-16" />
              <div className="flex-1 min-w-0 basis-48">
                <p className="font-medium text-fg break-words">{name(x)}</p>
                <p className="text-xs text-fg-muted mt-0.5 break-words">
                  <time dateTime={x.createdAt}>{formatDate(x.createdAt, locale)}</time>
                  {x.reason && <> · {x.reason}</>}
                </p>
              </div>
              {canManage && (
                <button type="button" className={smallButton} disabled={!!busy} onClick={() => allow(x)} aria-label={t('discovery.featured.never.removeNamed', { name: name(x) })} data-testid="featured-never-remove">
                  {t('discovery.featured.never.remove')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canManage && (
        <HelpCard as="form" help="discovery.featured-never-add" onSubmit={add} noValidate className="mt-4 rounded-lg border border-border bg-surface-2 p-4 grid gap-4 md:grid-cols-2" data-testid="featured-never-add" aria-labelledby={`${id}-add`}>
          <h4 id={`${id}-add`} className="md:col-span-2 text-base font-semibold text-fg">{t('discovery.featured.never.addTitle')}</h4>
          <div className="md:col-span-2 flex flex-col gap-1">
            <Autocomplete
              key={picker}
              kind="video"
              mode="pick"
              label={t('discovery.featured.pins.video')}
              placeholder={t('discovery.featured.pins.videoPlaceholder')}
              showIds={false}
              initialResults
              onChange={(value) => setVideo(value)}
              testId="featured-never-add-video"
            />
            {fieldError && <span className="text-sm text-danger-fg" data-testid="featured-never-add-error">{fieldError}</span>}
          </div>
          <label className="flex flex-col gap-1 text-sm text-fg md:col-span-2">
            {t('discovery.featured.never.reason')}
            <input className={fieldClass} value={reason} maxLength={DISCOVERY_NOTE_MAX} onChange={(e) => setReason(e.target.value)} data-testid="featured-never-add-reason" />
          </label>
          <div className="md:col-span-2">
            <button type="submit" className={primaryButtonClass} disabled={!!busy} data-testid="featured-never-add-submit">{t('discovery.featured.never.add')}</button>
          </div>
        </HelpCard>
      )}
    </div>
  );
}
