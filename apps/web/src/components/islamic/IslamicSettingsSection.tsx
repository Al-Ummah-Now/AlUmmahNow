'use client';

/**
 * Settings → Islamic features (owner 2026-12-20; wiki E21 §4 21.1 and 21.2; UNIFY §1–3), the body of
 * /settings/islamic. One master switch, off by default, whose label is the page's heading; turning it
 * on shows the rows below it. A row whose admin switch is off is not
 * rendered. Credits are not here: they are never optional.
 */
import { useEffect, useId, useMemo, useState } from 'react';
import { Bell, LocateFixed, MoonStar, Search } from 'lucide-react';
import {
  FIVE_PRAYERS,
  HIJRI_SHIFTS,
  PRAYER_METHODS,
  fillTemplate,
  formatHijriShift,
  islamicTranslations,
  type AsrMethod,
  type HijriShift,
  type PrayerMethod,
} from '@al-ummah/shared-types';
import { Switch } from '@/components/common/Switch';
import { useLanguage } from '@/hooks/useLanguage';
import { PRAYER_CITIES, cityName, resolveMethod } from '@/lib/islamic/cities';
import { updateIslamicPrefs } from '@/lib/islamic/prefs';
import { useIslamic } from '@/lib/islamic/useIslamic';
import '@/theme/islamic.css';

const ASR_METHODS: AsrMethod[] = ['standard', 'hanafi'];

export function IslamicSettingsSection() {
  const { lang, dir } = useLanguage();
  const uid = `isl${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const t = islamicTranslations(lang);
  const s = t.settings;
  const { available, features, prefs, city } = useIslamic();
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState('');
  const [locating, setLocating] = useState<'idle' | 'busy' | 'denied'>('idle');
  // Reminders on the web need the browser's notification permission, asked only by this button
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>('unsupported');
  useEffect(() => {
    setPermission(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);
  }, []);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return PRAYER_CITIES.slice(0, 5);
    return PRAYER_CITIES.filter((c) => c.name.en.toLowerCase().includes(q) || c.name.ar.includes(q)).slice(0, 5);
  }, [query]);

  if (!available) return null;

  const autoName = t.methods[resolveMethod('auto', city)];
  const methodLabel = (m: PrayerMethod) => (m === 'auto' ? fillTemplate(lang, s.methodAuto, { method: autoName }) : t.methods[m]);

  const useLocation = () => {
    if (!('geolocation' in navigator)) return setLocating('denied');
    setLocating('busy');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        // The nearest catalogue city, found here; the coordinates are dropped at once
        const { latitude, longitude } = pos.coords;
        let best = PRAYER_CITIES[0];
        let bestD = Infinity;
        for (const c of PRAYER_CITIES) {
          const d = (c.lat - latitude) ** 2 + (c.lon - longitude) ** 2;
          if (d < bestD) {
            bestD = d;
            best = c;
          }
        }
        updateIslamicPrefs({ cityId: best.id });
        setLocating('idle');
        setPicking(false);
      },
      () => setLocating('denied'),
      { maximumAge: 600_000, timeout: 10_000 },
    );
  };

  const prayerOn = features.prayerTimes;
  const anyReminder = Object.values(prefs.reminders).some(Boolean);
  const askPermission = () => {
    if (typeof Notification === 'undefined') return;
    void Notification.requestPermission().then(setPermission);
  };

  return (
    <section
      id="islamic"
      dir={dir}
      aria-labelledby={`${uid}-heading`}
      data-testid="islamic-settings"
      className="isl-settings rounded-lg border border-[var(--fanous-color-divider)] bg-[var(--fanous-color-surface)] p-6"
    >
      {/* The section's heading is the master switch's own label: one row, never a repeated title */}
      <div className="sw-row isl-master">
        <div className="isl-master-head">
          <span className="isl-badge" aria-hidden="true">
            <MoonStar />
          </span>
          <div className="min-w-0">
            <h1 id={`${uid}-heading`} className="text-xl font-bold text-[var(--fanous-color-text-primary)]">
              <label htmlFor={`${uid}-master`}>{s.title}</label>
            </h1>
            <p id={`${uid}-master-desc`} className="text-sm text-[var(--fanous-color-text-secondary)]">
              {s.description}
            </p>
          </div>
        </div>
        <Switch
          id={`${uid}-master`}
          checked={prefs.enabled}
          onCheckedChange={(enabled) => updateIslamicPrefs({ enabled })}
          aria-describedby={`${uid}-master-desc`}
          data-testid="islamic-master"
        />
      </div>

      {prefs.enabled && (
        <ul className="isl-rows divide-y divide-[var(--fanous-color-divider)]" data-testid="islamic-rows">
          {(prayerOn || features.qibla) && (
            <li className="py-3" data-testid="islamic-row-city">
              <div className="isl-city">
                <div className="min-w-0">
                  <p id={`${uid}-city`} className="text-sm font-medium text-[var(--fanous-color-text-primary)]">{s.city}</p>
                  <p className="isl-city-name" data-testid="islamic-city">{city ? cityName(city, lang) : s.cityNone}</p>
                </div>
                <div className="isl-city-actions">
                  <button type="button" className="b b-secondary b-sm" onClick={() => setPicking((v) => !v)} aria-expanded={picking} aria-controls={`${uid}-picker`}>
                    {s.change}
                  </button>
                  <button type="button" className="b b-ghost b-sm" onClick={useLocation} disabled={locating === 'busy'} aria-describedby={`${uid}-loc-note`}>
                    <LocateFixed aria-hidden="true" />
                    {s.useLocation}
                  </button>
                </div>
              </div>
              <p id={`${uid}-loc-note`} className="mt-1 text-xs text-[var(--fanous-color-text-muted)]">{s.locationNote}</p>
              {picking && (
                <div id={`${uid}-picker`} className="isl-picker">
                  <label htmlFor={`${uid}-search`} className="sr-only">{s.searchCity}</label>
                  <span className="isl-search">
                    <Search aria-hidden="true" />
                    <input
                      id={`${uid}-search`}
                      type="search"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder={s.searchCity}
                      autoComplete="off"
                      role="combobox"
                      aria-expanded="true"
                      aria-controls={`${uid}-cities`}
                    />
                  </span>
                  <ul id={`${uid}-cities`} role="listbox" aria-labelledby={`${uid}-city`} className="isl-cities">
                    {matches.map((c) => (
                      <li key={c.id} role="option" aria-selected={c.id === prefs.cityId}>
                        <button
                          type="button"
                          onClick={() => {
                            updateIslamicPrefs({ cityId: c.id });
                            setPicking(false);
                            setQuery('');
                          }}
                        >
                          {cityName(c, lang)}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </li>
          )}

          {prayerOn && (
            <li className="py-3" data-testid="islamic-row-method">
              <label htmlFor={`${uid}-method`} className="block text-sm font-medium text-[var(--fanous-color-text-primary)]">{s.method}</label>
              <p id={`${uid}-method-desc`} className="text-xs text-[var(--fanous-color-text-secondary)]">{s.methodDescription}</p>
              <select
                id={`${uid}-method`}
                value={prefs.calculationMethod}
                onChange={(e) => updateIslamicPrefs({ calculationMethod: e.target.value as PrayerMethod })}
                aria-describedby={`${uid}-method-desc`}
                className="isl-select"
                data-testid="islamic-method"
              >
                {PRAYER_METHODS.map((m) => (
                  <option key={m} value={m}>{methodLabel(m)}</option>
                ))}
              </select>
            </li>
          )}

          {prayerOn && (
            <li className="py-3" data-testid="islamic-row-asr">
              <p id={`${uid}-asr`} className="text-sm font-medium text-[var(--fanous-color-text-primary)]">{s.asr}</p>
              <p id={`${uid}-asr-desc`} className="text-xs text-[var(--fanous-color-text-secondary)]">{s.asrDescription}</p>
              {/* Segmented choice (UNIFY §3): a radio group, arrow keys move between the two */}
              <div className="isl-seg" role="radiogroup" aria-labelledby={`${uid}-asr`} aria-describedby={`${uid}-asr-desc`} data-testid="islamic-asr">
                {ASR_METHODS.map((a) => (
                  <button
                    key={a}
                    type="button"
                    role="radio"
                    aria-checked={prefs.asrMethod === a}
                    tabIndex={prefs.asrMethod === a ? 0 : -1}
                    onClick={() => updateIslamicPrefs({ asrMethod: a })}
                    onKeyDown={(e) => {
                      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
                      e.preventDefault();
                      const other = ASR_METHODS.find((m) => m !== a)!;
                      updateIslamicPrefs({ asrMethod: other });
                      (e.currentTarget.parentElement?.querySelector(`[data-asr="${other}"]`) as HTMLElement | null)?.focus();
                    }}
                    data-asr={a}
                  >
                    {a === 'standard' ? s.asrStandard : s.asrHanafi}
                  </button>
                ))}
              </div>
            </li>
          )}

          {prayerOn && (
            <li className="py-3" data-testid="islamic-row-reminders">
              <p id={`${uid}-rem`} className="text-sm font-medium text-[var(--fanous-color-text-primary)]">{s.reminders}</p>
              <p id={`${uid}-rem-desc`} className="text-xs text-[var(--fanous-color-text-secondary)]">{s.remindersDescription}</p>
              <div className="isl-chips" role="group" aria-labelledby={`${uid}-rem`} aria-describedby={`${uid}-rem-desc`}>
                {FIVE_PRAYERS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    className="chip"
                    aria-pressed={prefs.reminders[p]}
                    onClick={() => updateIslamicPrefs({ reminders: { ...prefs.reminders, [p]: !prefs.reminders[p] } })}
                  >
                    {t.prayers[p]}
                  </button>
                ))}
              </div>
              {anyReminder && permission !== 'granted' && permission !== 'unsupported' && (
                <div className="isl-permission">
                  <Bell aria-hidden="true" />
                  {permission === 'denied' ? (
                    <span>{s.remindersBlocked}</span>
                  ) : (
                    <button type="button" className="b b-secondary b-sm" onClick={askPermission}>
                      {s.remindersPermission}
                    </button>
                  )}
                </div>
              )}
            </li>
          )}

          {prayerOn && (
            <li className="sw-row py-3" data-testid="islamic-row-pause">
              <div>
                <label htmlFor={`${uid}-pause`} className="block text-sm font-medium text-[var(--fanous-color-text-primary)]">{s.pause}</label>
                <p id={`${uid}-pause-desc`} className="text-xs text-[var(--fanous-color-text-secondary)]">{s.pauseDescription}</p>
              </div>
              <Switch id={`${uid}-pause`} checked={prefs.pauseAtPrayer} onCheckedChange={(pauseAtPrayer) => updateIslamicPrefs({ pauseAtPrayer })} aria-describedby={`${uid}-pause-desc`} />
            </li>
          )}

          {features.qibla && (
            <li className="sw-row py-3" data-testid="islamic-row-qibla">
              <div>
                <label htmlFor={`${uid}-qibla`} className="block text-sm font-medium text-[var(--fanous-color-text-primary)]">{s.qibla}</label>
                <p id={`${uid}-qibla-desc`} className="text-xs text-[var(--fanous-color-text-secondary)]">{s.qiblaDescription}</p>
              </div>
              <Switch id={`${uid}-qibla`} checked={prefs.qiblaEnabled} onCheckedChange={(qiblaEnabled) => updateIslamicPrefs({ qiblaEnabled })} aria-describedby={`${uid}-qibla-desc`} />
            </li>
          )}

          {features.hijriCalendar && (
            <li className="py-3" data-testid="islamic-row-hijri">
              <div className="sw-row">
                <div>
                  <label htmlFor={`${uid}-hijri`} className="block text-sm font-medium text-[var(--fanous-color-text-primary)]">{s.hijri}</label>
                  <p id={`${uid}-hijri-desc`} className="text-xs text-[var(--fanous-color-text-secondary)]">{s.hijriDescription}</p>
                </div>
                <Switch id={`${uid}-hijri`} checked={prefs.hijriEnabled} onCheckedChange={(hijriEnabled) => updateIslamicPrefs({ hijriEnabled })} aria-describedby={`${uid}-hijri-desc`} />
              </div>
              {prefs.hijriEnabled && (
                <div className="isl-sub">
                  <label htmlFor={`${uid}-shift`} className="block text-sm font-medium text-[var(--fanous-color-text-primary)]">{s.hijriShift}</label>
                  <p id={`${uid}-shift-desc`} className="text-xs text-[var(--fanous-color-text-secondary)]">{s.hijriShiftDescription}</p>
                  <select
                    id={`${uid}-shift`}
                    value={prefs.hijriShiftDays}
                    onChange={(e) => updateIslamicPrefs({ hijriShiftDays: Number(e.target.value) as HijriShift })}
                    aria-describedby={`${uid}-shift-desc`}
                    className="isl-select isl-select-short"
                  >
                    {HIJRI_SHIFTS.map((n) => (
                      <option key={n} value={n}>{formatHijriShift(lang, n)}</option>
                    ))}
                  </select>
                </div>
              )}
            </li>
          )}

          {features.ramadanMode && prayerOn && features.hijriCalendar && (
            <li className="sw-row py-3" data-testid="islamic-row-ramadan">
              <div>
                <label htmlFor={`${uid}-ramadan`} className="block text-sm font-medium text-[var(--fanous-color-text-primary)]">{s.ramadan}</label>
                <p id={`${uid}-ramadan-desc`} className="text-xs text-[var(--fanous-color-text-secondary)]">{s.ramadanDescription}</p>
              </div>
              <Switch id={`${uid}-ramadan`} checked={prefs.ramadanMode} onCheckedChange={(ramadanMode) => updateIslamicPrefs({ ramadanMode })} aria-describedby={`${uid}-ramadan-desc`} />
            </li>
          )}
        </ul>
      )}

      {prefs.enabled && prayerOn && <p className="mt-2 text-xs text-[var(--fanous-color-text-muted)]">{s.deviceNote}</p>}
    </section>
  );
}
