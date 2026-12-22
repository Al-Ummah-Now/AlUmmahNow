'use client';

/**
 * The playlist's own fields: name and description in English and Arabic,
 * visibility and order (manual,
 * or automatic by a field in either direction). Shared by the create form,
 * the inline create in "Add to playlist" and the playlist editor.
 */

import React from 'react';
import { Lock, Globe, Hand, ArrowDownUp, Link2 } from 'lucide-react';
import {
  playlistTextTooLong,
  PLAYLIST_SORT_FIELDS,
  type PlaylistSortDirection,
  type PlaylistSortField,
  type PlaylistSortMode,
} from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { getTranslations } from '@/lib/i18n';
import { OptionCard } from '@/components/ui/OptionCard';
import { BilingualPair } from '@/components/bulkEdit/BilingualPair';
import { FIELD, LABEL, MUTED } from './styles';
import type { LocalizedPair } from '@/lib/playlists/playlist-names';
import { apiErrorMessage } from '@/lib/brand';
import '@/theme/playlist-tools.css';

export interface PlaylistDetailsValue {
  /** Name and description in each language (an empty one shows the other to its readers) */
  titleEn: string;
  titleAr: string;
  descriptionEn: string;
  descriptionAr: string;
  isPublic: boolean;
  /** With isPublic false: link-only (anyone with the link, never listed) instead of private */
  isUnlisted?: boolean;
  sortMode: PlaylistSortMode;
  sortField: PlaylistSortField;
  sortDirection: PlaylistSortDirection;
}

export const EMPTY_PLAYLIST_DETAILS: PlaylistDetailsValue = {
  titleEn: '',
  titleAr: '',
  descriptionEn: '',
  descriptionAr: '',
  isPublic: true,
  sortMode: 'manual',
  sortField: 'added',
  sortDirection: 'desc',
};

/** The API visibility of the chosen details: public, unlisted (link-only) or private. */
export function detailsVisibility(value: Pick<PlaylistDetailsValue, 'isPublic' | 'isUnlisted'>): 'public' | 'unlisted' | 'private' {
  if (value.isPublic) return 'public';
  return value.isUnlisted ? 'unlisted' : 'private';
}

/** The message for a name or description over its cap (the API refuses it too, never cutting it), else null. */
export function detailsTooLong(value: Pick<PlaylistDetailsValue, 'titleEn' | 'titleAr' | 'descriptionEn' | 'descriptionAr'>, lang: string): string | null {
  const code = playlistTextTooLong({ titles: [value.titleEn, value.titleAr], descriptions: [value.descriptionEn, value.descriptionAr] });
  return code && apiErrorMessage(code, 400, lang === 'ar' ? 'ar' : 'en');
}

interface Props {
  value: PlaylistDetailsValue;
  onChange: (next: PlaylistDetailsValue) => void;
  /** Prefix for element ids (several forms can be on one page). */
  idPrefix: string;
  /** Inline create: name, visibility and order only. */
  compact?: boolean;
  /** The editor shows the order next to the videos instead. */
  hideSort?: boolean;
  disabled?: boolean;
}

/** A choice card in the app's shared option-card style. */
function ChoiceCard({ name, checked, onSelect, icon, title, help, disabled, testId }: {
  name: string; checked: boolean; onSelect: () => void; icon: React.ReactNode; title: string; help: string; disabled?: boolean; testId?: string;
}) {
  return <OptionCard name={name} checked={checked} onSelect={onSelect} icon={icon} title={title} help={help} disabled={disabled} testId={testId} />;
}

/** The direction labels read naturally for each field ("Newest first", "A to Z"…). */
export function directionLabels(field: PlaylistSortField, t: ReturnType<typeof useLanguage>['t']): Record<PlaylistSortDirection, string> {
  const p = t.playlistTools;
  switch (field) {
    case 'added':
    case 'published':
      return { asc: p.dirOldest, desc: p.dirNewest };
    case 'title':
      return { asc: p.dirAZ, desc: p.dirZA };
    case 'views':
      return { asc: p.dirFewest, desc: p.dirMost };
    case 'duration':
      return { asc: p.dirShortest, desc: p.dirLongest };
  }
}

export function fieldLabel(field: PlaylistSortField, t: ReturnType<typeof useLanguage>['t']): string {
  const p = t.playlistTools;
  return { added: p.sortAdded, published: p.sortPublished, title: p.sortTitle, views: p.sortViews, duration: p.sortDuration }[field];
}

/** The order controls on their own (the editor shows them next to the video list). */
export function PlaylistSortFields({ value, onChange, idPrefix, disabled }: Omit<Props, 'compact' | 'hideSort'>) {
  const { t } = useLanguage();
  const p = t.playlistTools;
  const set = (patch: Partial<PlaylistDetailsValue>) => onChange({ ...value, ...patch });
  const dirs = directionLabels(value.sortField, t);
  return (
    <fieldset className="@container space-y-3" data-testid="playlist-sort">
      <legend className={LABEL}>{p.sortLabel}</legend>
      <div className="grid gap-2 @md:grid-cols-2">
        <ChoiceCard
          name={`${idPrefix}-sort-mode`}
          checked={value.sortMode === 'manual'}
          onSelect={() => set({ sortMode: 'manual' })}
          icon={<Hand className="h-4 w-4" aria-hidden="true" />}
          title={p.sortManual}
          help={p.sortManualHelp}
          disabled={disabled}
          testId="sort-mode-manual"
        />
        <ChoiceCard
          name={`${idPrefix}-sort-mode`}
          checked={value.sortMode === 'auto'}
          onSelect={() => set({ sortMode: 'auto' })}
          icon={<ArrowDownUp className="h-4 w-4" aria-hidden="true" />}
          title={p.sortAuto}
          help={p.sortAutoHelp}
          disabled={disabled}
          testId="sort-mode-auto"
        />
      </div>
      {value.sortMode === 'auto' && (
        <div className="grid gap-3 @md:grid-cols-2">
          <div>
            <label htmlFor={`${idPrefix}-sort-field`} className={LABEL}>{p.sortFieldLabel}</label>
            <select
              id={`${idPrefix}-sort-field`}
              value={value.sortField}
              disabled={disabled}
              onChange={(e) => set({ sortField: e.target.value as PlaylistSortField })}
              className={FIELD}
              data-testid="sort-field"
            >
              {PLAYLIST_SORT_FIELDS.map((field) => (
                <option key={field} value={field}>{fieldLabel(field, t)}</option>
              ))}
            </select>
          </div>
          <div role="group" aria-labelledby={`${idPrefix}-sort-direction-label`}>
            <span id={`${idPrefix}-sort-direction-label`} className={LABEL}>{p.sortDirectionLabel}</span>
            <div className="flex flex-wrap gap-2">
              {(['asc', 'desc'] as const).map((direction) => (
                <button
                  key={direction}
                  type="button"
                  aria-pressed={value.sortDirection === direction}
                  disabled={disabled}
                  onClick={() => set({ sortDirection: direction })}
                  className="chip"
                  data-testid={`sort-direction-${direction}`}
                >
                  {dirs[direction]}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </fieldset>
  );
}

interface PairFieldsProps {
  value: LocalizedPair;
  onChange: (next: LocalizedPair) => void;
  /** Prefix for element ids, unique on the page */
  idPrefix: string;
  /** Prefix for test ids when it differs from the ids' (rows that repeat a form) */
  testId?: string;
  disabled?: boolean;
}

/**
 * A playlist's name in English and Arabic, side by side like video titles. One is enough. Each box asks in
 * its own language: the Arabic box asks in Arabic even when the page is in English (#2581).
 */
export function PlaylistNameFields({ value, onChange, idPrefix, testId = idPrefix, disabled }: PairFieldsProps) {
  const { t, lang } = useLanguage();
  const p = t.playlistTools;
  const placeholder = (language: 'en' | 'ar') => {
    const own = (language === lang ? t : getTranslations(language)).playlistTools;
    return language === 'en' ? own.namePlaceholderEnglish : own.namePlaceholderArabic;
  };
  return (
    <div>
      <BilingualPair
        legend={p.namesLegend}
        labels={{ en: p.nameEnglish, ar: p.nameArabic }}
        textOf={(language) => value[language]}
        onTranslated={(language, text) => onChange({ ...value, [language]: text })}
        field="playlist"
        idPrefix={`${idPrefix}-title`}
        testId={`${testId}-title-pair`}
      >
        {(language, { heading }) => (
          <input
            id={`${idPrefix}-title-${language}`}
            type="text"
            value={value[language]}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, [language]: e.target.value })}
            placeholder={placeholder(language)}
            aria-labelledby={heading}
            aria-describedby={`${idPrefix}-title-help`}
            dir={language === 'ar' ? 'rtl' : 'ltr'}
            lang={language}
            className={FIELD}
            data-testid={`${testId}-title-${language}`}
          />
        )}
      </BilingualPair>
      <p id={`${idPrefix}-title-help`} className={`mt-2 text-xs ${MUTED}`}>{p.nameOneLanguage}</p>
    </div>
  );
}

/**
 * A playlist's description in English and Arabic. Each box asks in its own language (#2579): the UI's question
 * in the other box was laid out in that box's direction, so English in the Arabic box read "What is this playlist ?about"
 */
export function PlaylistDescriptionFields({ value, onChange, idPrefix, testId = idPrefix, disabled }: PairFieldsProps) {
  const { t, lang } = useLanguage();
  const p = t.playlistTools;
  return (
    <BilingualPair
      legend={p.descriptionsLegend}
      labels={{ en: p.descriptionEnglish, ar: p.descriptionArabic }}
      textOf={(language) => value[language]}
      onTranslated={(language, text) => onChange({ ...value, [language]: text })}
      field="playlist"
      idPrefix={`${idPrefix}-description`}
      testId={`${testId}-description-pair`}
    >
      {(language, { heading }) => (
        <textarea
          id={`${idPrefix}-description-${language}`}
          value={value[language]}
          rows={3}
          disabled={disabled}
          onChange={(e) => onChange({ ...value, [language]: e.target.value })}
          placeholder={(language === lang ? t : getTranslations(language)).playlist.descriptionPlaceholder}
          aria-labelledby={heading}
          dir={language === 'ar' ? 'rtl' : 'ltr'}
          lang={language}
          className={`${FIELD} resize-y`}
          data-testid={`${testId}-description-${language}`}
        />
      )}
    </BilingualPair>
  );
}

export default function PlaylistDetailsFields({ value, onChange, idPrefix, compact, hideSort, disabled }: Props) {
  const { t } = useLanguage();
  const set = (patch: Partial<PlaylistDetailsValue>) => onChange({ ...value, ...patch });
  return (
    <div className="@container space-y-4">
      <PlaylistNameFields
        value={{ en: value.titleEn, ar: value.titleAr }}
        onChange={(names) => set({ titleEn: names.en, titleAr: names.ar })}
        idPrefix={idPrefix}
        disabled={disabled}
      />

      {!compact && (
        <PlaylistDescriptionFields
          value={{ en: value.descriptionEn, ar: value.descriptionAr }}
          onChange={(texts) => set({ descriptionEn: texts.en, descriptionAr: texts.ar })}
          idPrefix={idPrefix}
          disabled={disabled}
        />
      )}

      <fieldset>
        <legend className={LABEL}>{t.playlist.visibilityLabel}</legend>
        <div className="grid gap-2 @2xl:grid-cols-3">
          <ChoiceCard
            name={`${idPrefix}-visibility`}
            checked={value.isPublic}
            onSelect={() => set({ isPublic: true, isUnlisted: false })}
            icon={<Globe className="h-4 w-4" aria-hidden="true" />}
            title={t.playlist.publicLabel}
            help={t.playlist.publicDescription}
            disabled={disabled}
          />
          <ChoiceCard
            name={`${idPrefix}-visibility`}
            checked={!value.isPublic && value.isUnlisted === true}
            onSelect={() => set({ isPublic: false, isUnlisted: true })}
            icon={<Link2 className="h-4 w-4" aria-hidden="true" />}
            title={t.playlist.unlistedLabel}
            help={t.playlist.unlistedDescription}
            disabled={disabled}
          />
          <ChoiceCard
            name={`${idPrefix}-visibility`}
            checked={!value.isPublic && value.isUnlisted !== true}
            onSelect={() => set({ isPublic: false, isUnlisted: false })}
            icon={<Lock className="h-4 w-4" aria-hidden="true" />}
            title={t.playlist.privateLabel}
            help={t.playlist.privateDescription}
            disabled={disabled}
          />
        </div>
      </fieldset>

      {!hideSort && <PlaylistSortFields value={value} onChange={onChange} idPrefix={idPrefix} disabled={disabled} />}
    </div>
  );
}
