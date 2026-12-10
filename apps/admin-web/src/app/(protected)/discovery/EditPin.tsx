'use client';

import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { DISCOVERY_MAX_PIN_POSITION, DISCOVERY_NOTE_MAX, type DiscoveryPinView } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { fieldClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { DateTimeField } from '@/components/DateField';
import { NumberField } from '@/components/forms/NumberField';
import { reportError } from '@/lib/errors/reporter';
import { updateDiscoveryPin } from '@/lib/api/discovery';
import { clampPosition, toInstant, toLocal, useFail, useItemName } from '@/components/discovery/pin-ui';

export function EditPin({ pin, onDone, onError }: { pin: DiscoveryPinView; onDone: (next: DiscoveryPinView | null) => void; onError: (m: string) => void }) {
  const { t } = useLanguage();
  const router = useRouter();
  const id = useId();
  const fail = useFail();
  const itemName = useItemName();
  const [position, setPosition] = useState(pin.position);
  const [startsAt, setStartsAt] = useState(toLocal(pin.startsAt));
  const [endsAt, setEndsAt] = useState(toLocal(pin.endsAt));
  const [note, setNote] = useState(pin.note ?? '');
  const [busy, setBusy] = useState(false);
  const [fieldError, setFieldError] = useState('');

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFieldError('');
    try {
      const r = await updateDiscoveryPin(pin.id, { position, startsAt: toInstant(startsAt), endsAt: toInstant(endsAt), note: note.trim() || null });
      if (!r.ok) {
        setFieldError(fail(r));
        if (r.status >= 500) reportError(new Error(r.error), { shown: true, status: r.status, extra: { action: 'discovery-pin-edit' } });
        return;
      }
      router.refresh();
      onDone(r.data.pin);
    } catch (e2) {
      reportError(e2, { shown: true, extra: { action: 'discovery-pin-edit' } });
      onError(t('discovery.errors.failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-3 md:grid-cols-2" data-testid="pin-edit-form" aria-label={t('discovery.pins.editNamed', { name: itemName(pin) })}>
      <p className="md:col-span-2 font-medium text-fg">{itemName(pin)}</p>
      <label className="flex flex-col gap-1 text-sm text-fg">
        {t('discovery.pins.position')}
        <NumberField min={1} max={DISCOVERY_MAX_PIN_POSITION} className={fieldClass} value={position} onChange={(e) => setPosition(clampPosition(e.target.value))} data-testid="pin-edit-position" />
      </label>
      <label className="flex flex-col gap-1 text-sm text-fg">
        {t('discovery.pins.note')}
        <input className={fieldClass} value={note} maxLength={DISCOVERY_NOTE_MAX} onChange={(e) => setNote(e.target.value)} data-testid="pin-edit-note" />
      </label>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-start`} className="text-sm text-fg">{t('discovery.pins.startsAt')}</label>
        <DateTimeField id={`${id}-start`} value={startsAt} onChange={(v) => setStartsAt(v ?? '')} />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-end`} className="text-sm text-fg">{t('discovery.pins.endsAt')}</label>
        <DateTimeField id={`${id}-end`} value={endsAt} onChange={(v) => setEndsAt(v ?? '')} />
      </div>
      {fieldError && <p className="md:col-span-2 text-sm text-danger-fg" data-testid="pin-edit-error">{fieldError}</p>}
      <div className="md:col-span-2 flex gap-2">
        <button type="submit" className={primaryButtonClass} disabled={busy} data-testid="pin-edit-save">{t('discovery.pins.save')}</button>
        <button type="button" className={secondaryButtonClass} onClick={() => onDone(null)} disabled={busy}>{t('discovery.pins.cancel')}</button>
      </div>
    </form>
  );
}
