'use client';

/**
 * The one pin form (Discovery › Pins, and the "Pin…" dialog of the video pages): Where (the top of
 * Home or Explore, a slot of a home row, of Explore's list or of a category), the slot, the video,
 * and folded under "More options" who sees it, the site language, start, end and a note. No
 * priority: when two pins compete the newest wins, unless an admin makes one win.
 *
 * A top place saves a featured pin, a slot place a video slot pin (both tables stay underneath).
 */
import { useId, useRef, useState } from 'react';
import {
  DISCOVERY_MAX_PIN_POSITION,
  DISCOVERY_NOTE_MAX,
  FEATURED_AUDIENCES,
  FEATURED_LANGUAGES,
  type DiscoveryAdminState,
  type DiscoveryPinView,
  type FeaturedAudience,
  type FeaturedLanguage,
  type FeaturedPinView,
} from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber, type MessageKey } from '@/i18n/translate';
import { fieldClass, primaryButtonClass } from '@/components/ui';
import { Autocomplete, type AutocompleteHandle } from '@/components/search/Autocomplete';
import { DateTimeField } from '@/components/DateField';
import { PageSave } from '@/components/settings';
import { Select } from '@/components/select/Select';
import { NumberField } from '@/components/forms/NumberField';
import { reportError } from '@/lib/errors/reporter';
import { addDiscoveryPin, addFeaturedPin } from '@/lib/api/discovery';
import { parsePlace, placeGroups, placeValue, type PinPlace } from './pin-model';
import { clampPosition, toInstant, useFail, usePlaceName } from './pin-ui';

export type PinAdded = { source: 'featured'; pin: FeaturedPinView } | { source: 'slot'; pin: DiscoveryPinView };

interface Props {
  categories: DiscoveryAdminState['categories'];
  /** The "Pin…" dialog: the video is chosen already */
  video?: { id: string; name: string };
  /** Where the form starts (default Home › Top) */
  initialPlace?: PinPlace;
  onPinned: (added: PinAdded, placeName: string) => void;
  onError: (message: string) => void;
  testId?: string;
  /** Heading level of the form's title (h3 in the Pins card, none in the dialog) */
  title?: boolean;
}


export function PinForm({ categories, video: fixed, initialPlace, onPinned, onError, testId = 'pin-form', title = true }: Props) {
  const { t, locale } = useLanguage();
  const id = useId();
  const fail = useFail();
  const placeName = usePlaceName(categories);
  const [place, setPlace] = useState<PinPlace>(initialPlace ?? { kind: 'top', surface: 'home' });
  const [slot, setSlot] = useState(1);
  const [video, setVideo] = useState(fixed?.id ?? '');
  const videoPicker = useRef<AutocompleteHandle>(null);
  const [picker, setPicker] = useState(0);
  const [audience, setAudience] = useState<FeaturedAudience>('everyone');
  const [language, setLanguage] = useState<FeaturedLanguage>('any');
  const [startsAt, setStartsAt] = useState('');
  const [endsAt, setEndsAt] = useState('');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const top = place.kind === 'top';
  const groups = placeGroups(categories).filter((g) => g.places.length > 0);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    onError('');
    if (!video) {
      setErrors({ video: t('discovery.unified.chooseVideo') });
      videoPicker.current?.focusForValidation();
      return;
    }
    setErrors({});
    setBusy(true);
    const window = { startsAt: toInstant(startsAt), endsAt: toInstant(endsAt), note: note.trim() || null };
    try {
      const added = place.kind === 'top'
        ? await addFeaturedPin({ surface: place.surface, video, audience, language, ...window })
            .then(r => r.ok ? { ok: true as const, source: 'featured' as const, pin: r.data.pin } : r)
        : await addDiscoveryPin({ rail: place.rail, kind: 'video', target: video, position: slot, ...window })
            .then(r => r.ok ? { ok: true as const, source: 'slot' as const, pin: r.data.pin } : r);
      if (!added.ok) {
        const message = added.code === 'invalid_target' ? t('discovery.unified.chooseVideo') : fail(added);
        const field = Object.keys(added.fields ?? {})[0];
        if (field) setErrors({ [field === 'target' ? 'video' : field === 'position' ? 'slot' : field]: message });
        onError(message);
        if (added.status >= 500) reportError(new Error(added.error), { shown: true, status: added.status, extra: { action: 'pin' } });
        return;
      }
      onPinned(added, placeName(place, top ? undefined : slot));
      if (!fixed) {
        setVideo('');
        setPicker((n) => n + 1);
      }
      setNote('');
      setStartsAt('');
      setEndsAt('');
    } catch (e2) {
      reportError(e2, { shown: true, extra: { action: 'pin' } });
      onError(t('discovery.errors.failed'));
    } finally {
      setBusy(false);
    }
  }

  const err = (field: string) =>
    errors[field] && (
      <span role="alert" id={`${id}-${field}-error`} className="text-sm text-danger-fg" data-testid={`${testId}-${field}-error`}>
        {errors[field]}
      </span>
    );
  const summary = top
    ? t('discovery.unified.advancedNow', { audience: t(`discovery.unified.audiences.${audience}` as MessageKey), language: t(`discovery.unified.languages.${language}` as MessageKey) })
    : t('discovery.unified.slotEveryone');

  return (
    <form onSubmit={submit} noValidate className="grid gap-4 md:grid-cols-2" data-testid={testId} aria-labelledby={title ? `${id}-title` : undefined} aria-label={title ? undefined : t('discovery.unified.addTitle')}>
      {title && (
        <h3 id={`${id}-title`} className="md:col-span-2 text-base font-semibold text-fg">
          {t('discovery.unified.addTitle')}
        </h3>
      )}
      <div className="flex flex-col gap-1 text-sm text-fg">
        <label htmlFor={`${id}-where`}>{t('discovery.unified.where')}</label>
        <Select
          id={`${id}-where`}
          className={fieldClass}
          value={placeValue(place)}
          onChange={(e) => {
            const next = parsePlace(e.target.value);
            if (next) setPlace(next);
          }}
          data-testid={`${testId}-where`}
        >
          {groups.map((g) => (
            <optgroup key={g.group} label={t(`discovery.unified.groups.${g.group}` as MessageKey)}>
              {g.places.map((p) => (
                <option key={placeValue(p)} value={placeValue(p)}>
                  {placeName(p)}
                </option>
              ))}
            </optgroup>
          ))}
        </Select>
      </div>
      {top ? (
        <div className="hidden md:block" aria-hidden="true" />
      ) : (
        <label className="flex flex-col gap-1 text-sm text-fg">
          {t('discovery.unified.slot')}
          <NumberField
            min={1}
            max={DISCOVERY_MAX_PIN_POSITION}
            className={fieldClass}
            value={slot}
            onChange={(e) => setSlot(clampPosition(e.target.value))}
            aria-describedby={`${id}-slot-help${errors.slot ? ` ${id}-slot-error` : ''}`}
            data-testid={`${testId}-slot`}
          />
          <span id={`${id}-slot-help`} className="text-xs text-fg-muted">
            {t('discovery.unified.slotHelp', { first: formatNumber(1, locale) })}
          </span>
          {err('slot')}
        </label>
      )}
      <div className="md:col-span-2 flex flex-col gap-1">
        {err('video')}
        {fixed ? (
          <p className="text-sm text-fg">
            <span className="text-fg-muted">{t('discovery.unified.video')}: </span>
            <span className="font-medium break-words" data-testid={`${testId}-video-fixed`}>{fixed.name}</span>
          </p>
        ) : (
          <Autocomplete
            key={picker}
            ref={videoPicker}
            fieldId={`${id}-video`}
            errorId={errors.video ? `${id}-video-error` : undefined}
            kind="video"
            mode="pick"
            label={t('discovery.unified.video')}
            hint={t('discovery.unified.videoHelp')}
            placeholder={t('discovery.unified.videoPlaceholder')}
            showIds={false}
            initialResults
            onChange={(value) => { setVideo(value); if (value && errors.video) setErrors(({ video: _video, ...rest }) => rest); }}
            testId={`${testId}-video`}
          />
        )}
      </div>
      <details className="md:col-span-2 rounded border border-border bg-surface px-3 py-2 group" data-testid={`${testId}-advanced`}>
        <summary className="cursor-pointer min-h-11 flex flex-wrap items-center gap-x-2 text-sm text-fg">
          <span className="font-medium">{t('discovery.unified.advanced')}</span>
          <span className="text-fg-muted">{summary}</span>
        </summary>
        <div className="grid gap-4 md:grid-cols-2 pt-3 pb-2">
          {top ? (
            <>
              <div className="flex flex-col gap-1 text-sm text-fg">
                <label htmlFor={`${id}-audience`}>{t('discovery.unified.audience')}</label>
                <Select id={`${id}-audience`} className={fieldClass} value={audience} onChange={(e) => setAudience(e.target.value as FeaturedAudience)} data-testid={`${testId}-audience`}>
                  {FEATURED_AUDIENCES.map((a) => (
                    <option key={a} value={a}>{t(`discovery.unified.audiences.${a}` as MessageKey)}</option>
                  ))}
                </Select>
              </div>
              <div className="flex flex-col gap-1 text-sm text-fg">
                <label htmlFor={`${id}-language`}>{t('discovery.unified.language')}</label>
                <Select id={`${id}-language`} className={fieldClass} value={language} onChange={(e) => setLanguage(e.target.value as FeaturedLanguage)} data-testid={`${testId}-language`}>
                  {FEATURED_LANGUAGES.map((l) => (
                    <option key={l} value={l}>{t(`discovery.unified.languages.${l}` as MessageKey)}</option>
                  ))}
                </Select>
              </div>
            </>
          ) : null}
          <div className="flex flex-col gap-1">
            <label htmlFor={`${id}-start`} className="text-sm text-fg">{t('discovery.unified.startsAt')}</label>
            <DateTimeField id={`${id}-start`} value={startsAt} onChange={(v) => setStartsAt(v ?? '')} testId={`${testId}-starts`} />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={`${id}-end`} className="text-sm text-fg">{t('discovery.unified.endsAt')}</label>
            <DateTimeField id={`${id}-end`} value={endsAt} onChange={(v) => setEndsAt(v ?? '')} testId={`${testId}-ends`} />
            {err('endsAt')}
          </div>
          <label className="md:col-span-2 flex flex-col gap-1 text-sm text-fg">
            {t('discovery.unified.note')}
            <input className={fieldClass} value={note} maxLength={DISCOVERY_NOTE_MAX} onChange={(e) => setNote(e.target.value)} data-testid={`${testId}-note`} />
            {err('note')}
          </label>
        </div>
      </details>
      <PageSave className="!mt-0 md:col-span-2">
        <button type="submit" className={primaryButtonClass} disabled={busy} data-testid={`${testId}-submit`}>
          {busy ? t('discovery.unified.adding') : t('discovery.unified.add')}
        </button>
      </PageSave>
    </form>
  );
}
