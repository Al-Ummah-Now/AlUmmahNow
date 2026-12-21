'use client';

/**
 * Settings → Islamic features → City (wiki E21 §3, E21-D3): chosen by hand, or the nearest one to the
 * viewer. Both happen on the device: what is typed is not sent, and the coordinates are used once and
 * dropped. Only the chosen city's id is kept.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { LocateFixed, Search } from 'lucide-react';
import { fillTemplate } from '@al-ummah/shared-types';
import { islamicTranslations } from '@/lib/brand';
import { useLanguage } from '@/hooks/useLanguage';
import { logger } from '@/lib/logger-client';
import { cityPlace, cityName, loadCatalogue, type CityCatalogue, type PrayerCity } from '@/lib/islamic/cities';
import { updateIslamicPrefs } from '@/lib/islamic/prefs';

const GEONAMES_URL = 'https://www.geonames.org/';

export function CityRow({ cityId, city }: { cityId: string | null; city: PrayerCity | null }) {
  const { lang } = useLanguage();
  const s = islamicTranslations(lang).settings;
  const uid = `isl-city${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [catalogue, setCatalogue] = useState<CityCatalogue | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  const changeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!picking || catalogue) return undefined;
    let live = true;
    loadCatalogue()
      .then((loaded) => {
        if (live) setCatalogue(loaded);
      })
      .catch((error: unknown) => {
        logger.warn('[islamic] City catalogue not read', { error });
        if (live) setProblem(s.citiesFailed);
      });
    return () => {
      live = false;
    };
  }, [picking, catalogue, s.citiesFailed]);

  const matches = useMemo(() => catalogue?.search(query) ?? [], [catalogue, query]);
  const listed = matches.length > 0;

  const choose = (id: string) => {
    updateIslamicPrefs({ cityId: id });
    setPicking(false);
    setQuery('');
    setActive(0);
    setProblem(null);
    changeRef.current?.focus();
  };

  const locate = () => {
    setProblem(null);
    if (!('geolocation' in navigator)) return setProblem(s.locationFailed);
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        loadCatalogue()
          .then((loaded) => {
            const nearest = loaded.nearest(position.coords.latitude, position.coords.longitude);
            if (nearest) choose(nearest.id);
          })
          .catch((error: unknown) => {
            logger.warn('[islamic] City catalogue not read', { error });
            setProblem(s.citiesFailed);
          })
          .finally(() => setLocating(false));
      },
      () => {
        setLocating(false);
        setProblem(s.locationFailed);
        setPicking(true);
      },
      { maximumAge: 600_000, timeout: 10_000 },
    );
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      setPicking(false);
      changeRef.current?.focus();
    } else if (listed && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length);
    } else if (listed && e.key === 'Enter') {
      e.preventDefault();
      choose(matches[Math.min(active, matches.length - 1)].id);
    }
  };

  return (
    <li className="py-3" data-testid="islamic-row-city">
      <div className="isl-city">
        <div className="min-w-0">
          <p id={`${uid}-label`} className="text-sm font-medium text-[var(--fanous-color-text-primary)]">{s.city}</p>
          <p className="isl-city-name" data-testid="islamic-city">{city ? cityName(city, lang) : cityId ? '\u00a0' : s.cityNone}</p>
        </div>
        <div className="isl-city-actions">
          <button ref={changeRef} type="button" className="b b-secondary b-sm" onClick={() => setPicking((v) => !v)} aria-expanded={picking} aria-controls={`${uid}-picker`}>
            {cityId ? s.change : s.chooseCity}
          </button>
          <button type="button" className="b b-ghost b-sm" onClick={locate} disabled={locating} aria-busy={locating} aria-describedby={`${uid}-note`}>
            <LocateFixed aria-hidden="true" />
            {s.useLocation}
          </button>
        </div>
      </div>
      <p id={`${uid}-note`} className="mt-1 text-xs text-[var(--fanous-color-text-muted)]">{s.locationNote}</p>
      {problem && <p className="isl-alert" role="alert">{problem}</p>}
      {picking && (
        <div id={`${uid}-picker`} className="isl-picker">
          <label htmlFor={`${uid}-search`} className="sr-only">{s.searchCity}</label>
          <span className="isl-search">
            <Search aria-hidden="true" />
            <input
              id={`${uid}-search`}
              type="search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={onKeyDown}
              placeholder={s.searchCity}
              autoComplete="off"
              autoFocus
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={listed}
              aria-controls={`${uid}-list`}
              aria-activedescendant={listed ? `${uid}-option-${Math.min(active, matches.length - 1)}` : undefined}
            />
          </span>
          <ul id={`${uid}-list`} role="listbox" aria-labelledby={`${uid}-label`} className="isl-cities" hidden={!listed}>
            {matches.map((c, i) => (
              <li
                key={c.id}
                id={`${uid}-option-${i}`}
                role="option"
                aria-selected={c.id === cityId}
                data-active={i === active || undefined}
                className="isl-city-option"
                onClick={() => choose(c.id)}
              >
                {cityName(c, lang)}
                <span className="isl-city-country">{lang === 'ar' ? '، ' : ', '}{cityPlace(c, lang)}</span>
              </li>
            ))}
          </ul>
          {catalogue && query.trim() !== '' && !listed && <p className="isl-picker-note" role="status">{s.noCity}</p>}
          <p className="isl-cities-credit">
            <a href={GEONAMES_URL} target="_blank" rel="noopener noreferrer" className="isl-link">{fillTemplate(lang, s.citiesCredit, { source: 'GeoNames' })}</a>
          </p>
        </div>
      )}
    </li>
  );
}
