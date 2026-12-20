'use client';

import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import type { DiscoveryAdminState, PinLiveStatus } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatDate, formatNumber, type MessageKey } from '@/i18n/translate';
import Link from '@/components/AppLink';
import { EditorDialog, settingHref } from '@/components/settings';
import { cardClass } from '@/components/ui';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { HelpCard } from '@/components/help/HelpCard';
import { CardBang, Tip } from '@/components/discovery/PinTips';
import { PinForm } from '@/components/discovery/PinForm';
import { competition, pageOf, statusView, unifyPins, type UnifiedPin } from '@/components/discovery/pin-model';
import { smallButton, useFail, useItemName, usePlaceName } from '@/components/discovery/pin-ui';
import { restoreDiscoveryPin, getPinStatus, removeDiscoveryPin, removeFeaturedPin, restoreFeaturedPin, winDiscoveryPin, winFeaturedPin } from '@/lib/api/discovery';
import { EditFeaturedPin } from './FeaturedSection';
import { EditPin } from './EditPin';

function LiveStatus({ row, status, at }: { row: UnifiedPin; status?: PinLiveStatus; at?: string }) {
  const { t, locale } = useLanguage();
  const view = statusView(row, status, at);
  const viewer = (v: string) => t(`discovery.unified.who.${v}` as MessageKey);
  const language = (l: string) => t(`discovery.unified.siteLanguages.${l}` as MessageKey);
  const label = t(`discovery.unified.status.tones.${view.tone}` as MessageKey);
  const detail = () => {
    switch (view.key) {
      case 'language': return t(`discovery.unified.status.languageOnly.${view.language}` as MessageKey);
      case 'viewer': return t(`discovery.unified.status.viewerOnly.${view.viewer}` as MessageKey);
      case 'viewerLanguage': return t('discovery.unified.status.viewerLanguage', { viewer: viewer(view.viewer!), language: language(view.language!) });
      case 'some': return t('discovery.unified.status.some', { who: view.segments!.map(s => t('discovery.unified.whoItem', { viewer: viewer(s.viewer), language: language(s.language) })).join(locale === 'ar' ? '، ' : ', ') });
      case 'scheduled': return t('discovery.unified.status.scheduled', { start: formatDate(row.pin.startsAt!, locale, true) });
      case 'updating':
      case 'updatingRanking': return t(`discovery.unified.status.${view.key}`, { page: t(`discovery.unified.pages.${pageOf(row.place)}`) });
      case 'notShowing': return t('discovery.unified.status.notShowing', { reason: t(`discovery.unified.reasons.${view.reason}` as MessageKey) });
      default: return t(`discovery.unified.status.${view.key}`);
    }
  };
  const toneClass = { live: 'bg-chip-resolved-bg text-chip-resolved-fg', partial: 'bg-chip-reviewing-bg text-chip-reviewing-fg', updating: 'bg-chip-reviewing-bg text-chip-reviewing-fg', off: 'bg-chip-pending-bg text-chip-pending-fg', scheduled: 'bg-surface-2 text-fg', ended: 'bg-chip-dismissed-bg text-chip-dismissed-fg', unknown: 'bg-surface-2 text-fg' };
  const time = status?.updatingUntil || status?.liveSince;
  const slot = (n: number | null) => n === null ? '—' : formatNumber(n, locale);
  return <div className="space-y-1 text-sm">
    <Tip data-help="discovery.pin.status" label={label} text={t(`discovery.unified.status.toneHelp.${view.tone}`)}>
      <span className={`rounded-full px-2 py-1 ${toneClass[view.tone]}`}>{detail()}</span>
    </Tip>
    {status?.kind === 'partial' && status.reason && <p>{t(`discovery.unified.reasons.${status.reason}`)}</p>}
    {time && <p className="text-fg-muted">{t(status?.updatingUntil ? 'discovery.unified.status.liveBy' : 'discovery.unified.status.liveSince', { time: formatDate(time, locale, true) })}</p>}
    {status?.exploreSlots && <p>{t('discovery.unified.status.exploreSlots', { all: slot(status.exploreSlots.all), en: slot(status.exploreSlots.en), ar: slot(status.exploreSlots.ar) })}</p>}
    {status?.slots && (status.slots.en || status.slots.ar) && <p>{t('discovery.unified.status.slots', { en: slot(status.slots.en), ar: slot(status.slots.ar) })}</p>}
  </div>;
}

export function UnifiedPins({ initial, onError, onNotice }: { initial: DiscoveryAdminState; onError: (message: string) => void; onNotice: (message: string) => void }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const undoable = useUndoableAction();
  const fail = useFail();
  const name = useItemName();
  const place = usePlaceName(initial.categories);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, transition] = useTransition();
  const refresh = () => transition(() => router.refresh());
  const [report, setReport] = useState(initial.pinStatus);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (next: typeof report) => {
      if (!active) return;
      setReport(next);
      if (!next) return;
      const reportAt = Date.parse(next.at);
      const boundaries = [...initial.pins, ...(initial.featured?.pins ?? [])]
        .flatMap(p => [p.startsAt, p.endsAt])
        .filter((date): date is string => !!date)
        .map(Date.parse).filter(time => time > reportAt);
      const untilBoundary = Math.min(...boundaries) - Date.now() + 1000;
      const delay = Math.min(untilBoundary, next.pins.some(p => p.kind === 'updating') ? 15000 : Infinity);
      if (Number.isFinite(delay)) {
        timer = setTimeout(async () => {
          try {
            const result = await getPinStatus();
            schedule(result.ok ? result.data : null);
          } catch { schedule(null); }
        }, Math.max(1000, Math.min(delay, 2147483647)));
      }
    };
    schedule(initial.pinStatus);
    return () => { active = false; clearTimeout(timer); };
  }, [initial.pinStatus, initial.pins, initial.featured]);
  const statuses = new Map(report?.pins.map(s => [s.pinId, s]));
  const rows = unifyPins(initial.featured?.pins ?? [], initial.pins, initial.categories);
  const names = new Map([...rows.map(row => [row.id, name(row.pin)] as const), ...initial.pins.map(p => [p.id, name(p)] as const)]);
  async function change(row: UnifiedPin, win: boolean) {
    setBusy(true);
    onError('');
    try {
      if (win) {
        const r = row.source === 'featured' ? await winFeaturedPin(row.id) : await winDiscoveryPin(row.id);
        if (!r.ok) throw new Error(fail(r));
        onNotice(t('discovery.unified.won', { name: name(row.pin), place: place(row.place) }));
      } else {
        await undoable.run({
          action: async () => {
            if (row.source === 'featured') {
              const r = await removeFeaturedPin(row.id);
              if (!r.ok) throw new Error(fail(r));
              return null;
            }
            const r = await removeDiscoveryPin(row.id);
            if (!r.ok) throw new Error(fail(r));
            return r.data.receipt;
          },
          undo: async receipt => {
            const r = receipt === null ? await restoreFeaturedPin(row.id) : await restoreDiscoveryPin(row.id, receipt);
            if (!r.ok) throw new Error(fail(r));
            refresh();
          },
          message: t('discovery.unified.removed', { name: name(row.pin) }),
        });
      }
      refresh();
    } catch (error) { onError(error instanceof Error ? error.message : t('discovery.errors.failed')); }
    finally { setBusy(false); }
  }
  const done = (saved: unknown) => { setEditing(null); if (saved) { onNotice(t('discovery.unified.saved')); refresh(); } };
  return <HelpCard help="discovery.pins" data-help="discovery.pins" className={`relative space-y-4 text-start ${cardClass}`} aria-labelledby="unified-pins-title">
    <h2 id="unified-pins-title" className="text-xl font-semibold">{t('discovery.unified.title')}</h2>
    {!initial.featured && <p role="alert">{t('discovery.loadError')}</p>}
    {initial.featured && rows.length === 0 && <p>{t('discovery.unified.empty')}</p>}
    <ul className="space-y-2">{rows.map(row => {
      const opponents = competition(row, statuses);
      const fix = statusView(row, statuses.get(row.id)).fix;
      return <li key={row.id} className="relative rounded border border-border p-3 space-y-2">
        <CardBang data-help="discovery.pin" title={name(row.pin)} text={t('discovery.unified.newestWins')} />
        <p className="pe-8 font-semibold">{name(row.pin)}</p>
        <p>{place(row.place, row.source === 'slot' ? row.position : undefined)}</p>
        <LiveStatus row={row} status={statuses.get(row.id)} at={report?.at} />
        {row.source === 'featured' && <p className="text-sm text-fg-muted">{t('discovery.unified.advancedNow', {
          audience: t(`discovery.unified.audiences.${row.pin.audience}`), language: t(`discovery.unified.languages.${row.pin.language}`),
        })}</p>}
        {row.pin.endsAt && <p>{t('discovery.pins.until', { end: formatDate(row.pin.endsAt, locale, true) })}</p>}
        {row.pin.note && <p>{row.pin.note}</p>}
        {opponents.beats.length > 0 && <p>{t('discovery.unified.wins', { names: opponents.beats.map(id => names.get(id) ?? t('discovery.pins.missing')).join(locale === 'ar' ? '، ' : ', ') })}</p>}
        {opponents.beatenBy.map(b => <p key={b.pinId}>{t('discovery.unified.beatenBy', { name: names.get(b.pinId) ?? t('discovery.pins.missing'), why: t(`discovery.unified.why.${b.why}`) })}</p>)}
        {editing === row.id && (
          <EditorDialog title={t('discovery.unified.editNamed', { name: name(row.pin) })} testId="unified-pin-edit" onClose={() => setEditing(null)}>
            {row.source === 'featured' ? <EditFeaturedPin pin={row.pin} onDone={done} onError={onError} /> : <EditPin pin={row.pin} onDone={done} onError={onError} />}
          </EditorDialog>
        )}
        {initial.canManage && (<div className="flex flex-wrap gap-2">
          {fix === 'openVideo' && <Link className={smallButton} href={`/videos/${encodeURIComponent(row.videoId)}`}>{t('discovery.unified.fixes.openVideo')}</Link>}
          {fix === 'turnOnRow' && <Link className={smallButton} href={settingHref('discovery-home-rails')}>{t('discovery.unified.fixes.turnOnRow')}</Link>}
          {fix === 'allow' && <Link className={smallButton} href="/discovery/exclusions">{t('discovery.unified.fixes.allow')}</Link>}
          {fix === 'rankNow' && <Link className={smallButton} href="/discovery/home">{t('discovery.unified.fixes.rankNow')}</Link>}
          {opponents.beatenBy.length > 0 && <button type="button" className={smallButton} disabled={busy || pending} onClick={() => change(row, true)}>{t('discovery.unified.makeWin')}</button>}
          <button type="button" className={smallButton} disabled={busy || pending} onClick={() => setEditing(row.id)} aria-label={t('discovery.unified.editNamed', { name: name(row.pin) })}>{t(fix === 'changeSlot' || fix === 'changeAudience' ? `discovery.unified.fixes.${fix}` : 'discovery.unified.edit')}</button>
          <button type="button" className={smallButton} disabled={busy || pending} onClick={() => change(row, false)} aria-label={t('discovery.unified.removeNamed', { name: name(row.pin) })}>{t('discovery.unified.remove')}</button>
        </div>)}
      </li>;
    })}</ul>
    {initial.canManage && <PinForm categories={initial.categories} onPinned={(_, where) => { onNotice(t('discovery.unified.added', { place: where })); refresh(); }} onError={onError} />}
  </HelpCard>;
}
