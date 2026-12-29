'use client';

import { useId, useState, type ReactNode } from 'react';
import {
  EDGE_RATE_LIMIT_NAMES,
  localizeDigits,
  type CollaboratorLimitView,
  type CommunityUploadLimitsView,
  type CommunityUploadSizes,
  type EdgeRateLimitName,
  type EdgeRateLimits,
  type EdgeRateLimitsView,
} from '@al-ummah/shared-types';
import type { ActionResult } from '@/lib/api/errors';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber, type MessageKey } from '@/i18n/translate';
import { ErrorAlert, cardClass, fieldClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';
import { LocalTime } from '@/components/LocalTime';
import { RelatedSettings, SETTING_SECTION_CLASS, SettingsForm, useSettingsRefresh, settingAnchorId, useDraft } from '@/components/settings';
import { HelpCard } from '@/components/help/HelpCard';
import { HelpTip, SettingLabel } from '@/components/help/HelpTip';
import { checkCommunityUploadInput, rateLimitHistoryDiff, wholeInRange } from './platform-limits-form';
import { Select } from '@/components/select/Select';

export interface PlatformLimitsHistoryEntry {
  id: string;
  oldValue: string | null;
  newValue: string;
  actorId: string;
  createdAt: string;
}

export function parseJson(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function LastChanged({ updatedAt, updatedBy, testId }: { updatedAt: string | null; updatedBy: string | null; testId: string }) {
  const { t } = useLanguage();
  return (
    <p className="text-sm text-fg-muted" data-testid={testId}>
      {updatedAt
        ? fillNodes(t('platformSettings.lastChanged'), {
            date: <LocalTime value={updatedAt} withTime />,
            actor: updatedBy ? <UserName id={updatedBy} showEmail={false} /> : '—',
          })
        : t('platformSettings.neverChanged')}
    </p>
  );
}

export function History({
  entries,
  format,
  testId,
}: {
  entries: PlatformLimitsHistoryEntry[];
  format: (entry: PlatformLimitsHistoryEntry) => { from: string; to: string };
  testId: string;
}) {
  const { t } = useLanguage();
  return (
    <>
      <h3 className="text-sm font-semibold text-fg mt-6 mb-2">{t('platformSettings.historyTitle')}</h3>
      {entries.length === 0 ? (
        <p className="text-sm text-fg-muted">{t('platformSettings.historyEmpty')}</p>
      ) : (
        <ul className="space-y-1 text-sm text-fg-muted" data-testid={testId}>
          {entries.map((h) => {
            const { from, to } = format(h);
            // A change whose save failed after its audit row (admin-api marks it): shown, never as if it applied
            const failed = parseJson(h.newValue)?.failed === true;
            return (
              <li key={h.id} className={failed ? 'text-danger-fg' : undefined} data-failed={failed ? 'true' : undefined}>
                {fillNodes(t(failed ? 'platformSettings.historyEntryFailed' : 'platformSettings.historyEntry', { from, to }), {
                  date: <LocalTime value={h.createdAt} withTime />,
                  actor: <UserName id={h.actorId} showEmail={false} />,
                })}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

export function useSaveState() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  return { busy, setBusy, error, setError, notice, setNotice };
}

export function Footer({
  canEdit,
  readOnlyText,
  error,
  notice,
  prefix,
}: {
  canEdit: boolean;
  readOnlyText: string;
  error: string | null;
  notice: string | null;
  prefix: string;
}): ReactNode {
  return (
    <>
      {!canEdit && (
        <p className="text-sm text-fg-muted" data-testid={`${prefix}-read-only`}>
          {readOnlyText}
        </p>
      )}
      {error && <ErrorAlert testId={`${prefix}-save-error`}>{error}</ErrorAlert>}
      <p role="status" className="text-sm text-fg" data-testid={`${prefix}-saved`}>
        {notice}
      </p>
    </>
  );
}

/**
 * Rate limits (#1430): per-minute limits on the edge rate-limit bindings. Each binding's configured
 * limit is the ceiling; an admin picks a lower value the binding can enforce exactly (it spends
 * more units per request). Every admin role reads; super admins (ops:manage) change them.
 */
export function RateLimitsSetting({
  view,
  history,
  save: saveLimits,
}: {
  view: EdgeRateLimitsView;
  history: PlatformLimitsHistoryEntry[];
  save: (limits: EdgeRateLimits) => Promise<ActionResult<EdgeRateLimitsView>>;
}) {
  const { t, locale } = useLanguage();
  const refresh = useSettingsRefresh();
  const ids = useId();
  const canEdit = view.canEdit === true;
  const saved = Object.fromEntries(view.rows.map((r) => [r.name, r.perMinute])) as Record<EdgeRateLimitName, number>;
  const [values, setValues] = useDraft<Record<EdgeRateLimitName, number>>('rate-limits', 'values', saved);
  const { busy, setBusy, error, setError, notice, setNotice } = useSaveState();
  const n = (value: number) => formatNumber(value, locale);
  const unchanged = view.rows.every((r) => values[r.name] === saved[r.name]);
  const nameOf = (name: string) =>
    (EDGE_RATE_LIMIT_NAMES as string[]).includes(name) ? t(`platformSettings.rateLimitNames.${name}` as MessageKey) : name;

  const format = (entry: PlatformLimitsHistoryEntry) => {
    const before = parseJson(entry.oldValue) ?? {};
    const after = parseJson(entry.newValue) ?? {};
    // Over every binding either side names, a missing one at its ceiling (platform-limits-form.ts)
    const diff = rateLimitHistoryDiff(before, after);
    const side = (values: Record<string, number>) =>
      diff.names.length === 0
        ? '—'
        : diff.names.map((k) => t('platformSettings.rateLimitEntry', { name: nameOf(k), value: n(values[k]) })).join(t('platformSettings.listJoin'));
    return { from: side(diff.before), to: side(diff.after) };
  };

  async function save(): Promise<boolean> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await saveLimits(values);
      if (!result.ok) {
        logger.warn('[platform-settings] Rate limits save failed', { status: result.status });
        setError(result.status === 401 ? t('errors.notAuthenticated') : t('platformSettings.rateLimitsSaveFailed'));
        return false;
      }
      setNotice(t('platformSettings.rateLimitsSaved'));
      refresh();
      return true;
    } catch (e) {
      logger.error('[platform-settings] Rate limits save request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('platformSettings.rateLimitsSaveFailed'));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <HelpCard
      help="platform-settings.rate-limits"
      id={settingAnchorId('platform-rate-limits')}
      className={`${cardClass} ${SETTING_SECTION_CLASS} mb-6`}
      aria-labelledby={`${ids}-title`}
      data-testid="rate-limits-setting"
      data-default={view.isDefault ? 'true' : 'false'}
    >
      <h2 id={`${ids}-title`} className="text-lg font-semibold text-fg mb-1 inline-flex items-center gap-1">
        {t('platformSettings.rateLimitsTitle')}
        <HelpTip id="platform.rateLimits.perMinute" />
      </h2>
      <p className="text-sm text-fg-muted mb-4">{t('platformSettings.rateLimitsSubtitle')}</p>

      <SettingsForm id="rate-limits" dirty={!unchanged} busy={busy} canSave={canEdit} onSave={save}>
        <fieldset disabled={!canEdit || busy} className="grid gap-4 sm:grid-cols-2">
          <legend className="sr-only">{t('platformSettings.rateLimitsTitle')}</legend>
          {view.rows.map((row) => (
            <div data-setting={`rate-limits.${row.name}`} key={row.name} className="flex flex-col gap-1 text-sm text-fg-muted">
              <label htmlFor={`${ids}-${row.name}`} className="text-fg">
                {nameOf(row.name)}
              </label>
              <Select
                id={`${ids}-${row.name}`}
                data-help="platform.rateLimits.perMinute"
                value={String(values[row.name])}
                onChange={(e) => {
                  setValues((prev) => ({ ...prev, [row.name]: Number(e.target.value) }));
                  setError(null);
                  setNotice(null);
                }}
                aria-describedby={`${ids}-${row.name}-help`}
                className={fieldClass}
                data-testid={`rate-limit-${row.name}`}
              >
                {row.choices.map((choice) => (
                  <option key={choice} value={String(choice)}>
                    {choice === row.ceiling
                      ? t('platformSettings.rateLimitCeilingOption', { value: n(choice) })
                      : t('platformSettings.rateLimitOption', { value: n(choice) })}
                  </option>
                ))}
              </Select>
              <span id={`${ids}-${row.name}-help`} className="text-xs">
                {t('platformSettings.rateLimitHint', { ceiling: n(row.ceiling), lowest: n(row.choices[row.choices.length - 1] ?? 1) })}
              </span>
            </div>
          ))}
        </fieldset>

        <LastChanged updatedAt={view.updatedAt} updatedBy={view.updatedBy} testId="rate-limits-last-changed" />
        <Footer
          canEdit={canEdit}
          readOnlyText={t('platformSettings.rateLimitsReadOnly')}
          error={error}
          notice={notice}
          prefix="rate-limits"
        />
      </SettingsForm>

      <History entries={history} format={format} testId="rate-limits-history" />
      <RelatedSettings settingId="platform-rate-limits" />
    </HelpCard>
  );
}

/**
 * Community uploads (#1430): the largest image and GIF a post may carry. Read by the API on every
 * upload (30 s cache) and by the web post forms. Every admin role reads; admins (settings:manage) change them.
 */
export function CommunityUploadsSetting({
  view,
  history,
  save: saveSizes,
}: {
  view: CommunityUploadLimitsView;
  history: PlatformLimitsHistoryEntry[];
  save: (input: CommunityUploadSizes) => Promise<ActionResult<CommunityUploadLimitsView>>;
}) {
  const { t, locale } = useLanguage();
  const refresh = useSettingsRefresh();
  const ids = useId();
  const canEdit = view.canEdit === true;
  const [imageText, setImageText] = useDraft('community-uploads', 'image', localizeDigits(locale, view.imageMb));
  const [gifText, setGifText] = useDraft('community-uploads', 'gif', localizeDigits(locale, view.gifMb));
  const { busy, setBusy, error, setError, notice, setNotice } = useSaveState();
  const n = (value: number) => formatNumber(value, locale);
  const check = checkCommunityUploadInput(imageText, gifText, view.range);
  const unchanged = check.ok && check.value.imageMb === view.imageMb && check.value.gifMb === view.gifMb;
  // Marked invalid only once a save was tried, the error read with the field
  const [attempted, setAttempted] = useState(false);
  const rangeError = t('platformSettings.communityUploadsRangeError', { min: n(view.range.min), max: n(view.range.max) });
  const showInvalid = (field: 'imageMb' | 'gifMb') => attempted && !check.ok && check.field === field;
  const describedBy = (field: 'image' | 'gif', key: 'imageMb' | 'gifMb') => [`${ids}-${field}-help`, showInvalid(key) ? `${ids}-${field}-error` : ''].filter(Boolean).join(' ');

  const format = (entry: PlatformLimitsHistoryEntry) => {
    const side = (raw: string | null) => {
      const doc = parseJson(raw);
      if (!doc || typeof doc.imageMb !== 'number' || typeof doc.gifMb !== 'number') return '—';
      return t('platformSettings.communityUploadsSummary', { image: n(doc.imageMb), gif: n(doc.gifMb) });
    };
    return { from: side(entry.oldValue), to: side(entry.newValue) };
  };

  async function save(): Promise<boolean> {
    setAttempted(true);
    if (!check.ok) {
      setError(rangeError);
      document.getElementById(`${ids}-${check.field === 'imageMb' ? 'image' : 'gif'}`)?.focus();
      return false;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await saveSizes(check.value);
      if (!result.ok) {
        logger.warn('[platform-settings] Community upload sizes save failed', { status: result.status });
        setError(result.status === 401 ? t('errors.notAuthenticated') : t('platformSettings.communityUploadsSaveFailed'));
        return false;
      }
      setAttempted(false);
      setNotice(t('platformSettings.communityUploadsSaved'));
      refresh();
      return true;
    } catch (e) {
      logger.error('[platform-settings] Community upload sizes save request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('platformSettings.communityUploadsSaveFailed'));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const hint = (defaultValue: number) =>
    t('platformSettings.communityUploadsHint', { min: n(view.range.min), max: n(view.range.max), defaultValue: n(defaultValue) });

  return (
    <HelpCard
      help="platform-settings.community-uploads"
      id={settingAnchorId('platform-community-uploads')}
      className={`${cardClass} ${SETTING_SECTION_CLASS} mb-6`}
      aria-labelledby={`${ids}-title`}
      data-testid="community-uploads-setting"
      data-image-mb={view.imageMb}
      data-gif-mb={view.gifMb}
    >
      <h2 id={`${ids}-title`} className="text-lg font-semibold text-fg mb-1">
        {t('platformSettings.communityUploadsTitle')}
      </h2>
      <p className="text-sm text-fg-muted mb-4">{t('platformSettings.communityUploadsSubtitle')}</p>

      <SettingsForm id="community-uploads" dirty={!unchanged} busy={busy} canSave={canEdit} onSave={save}>
        <fieldset disabled={!canEdit || busy} className="grid gap-4 sm:grid-cols-2">
          <legend className="sr-only">{t('platformSettings.communityUploadsTitle')}</legend>
          <div data-setting="community-uploads.image" className="flex flex-col gap-1 text-sm text-fg-muted">
            <SettingLabel htmlFor={`${ids}-image`} helpId="platform.communityUploads.imageMb">
              {t('platformSettings.communityUploadsImage')}
            </SettingLabel>
            <input
              id={`${ids}-image`}
              data-help="platform.communityUploads.imageMb"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={imageText}
              onChange={(e) => {
                setImageText(e.target.value);
                setError(null);
                setNotice(null);
              }}
              aria-describedby={describedBy('image', 'imageMb')}
              aria-invalid={showInvalid('imageMb') || undefined}
              className={`${fieldClass} rtl:text-right`}
              dir="ltr"
              data-testid="community-uploads-image-mb"
            />
            <span id={`${ids}-image-help`} className="text-xs">
              {hint(view.defaults.imageMb)}
            </span>
            {showInvalid('imageMb') && (
              <span id={`${ids}-image-error`} className="text-xs text-danger-fg" data-testid="community-uploads-image-error">
                {rangeError}
              </span>
            )}
          </div>
          <div data-setting="community-uploads.gif" className="flex flex-col gap-1 text-sm text-fg-muted">
            <SettingLabel htmlFor={`${ids}-gif`} helpId="platform.communityUploads.gifMb">
              {t('platformSettings.communityUploadsGif')}
            </SettingLabel>
            <input
              id={`${ids}-gif`}
              data-help="platform.communityUploads.gifMb"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={gifText}
              onChange={(e) => {
                setGifText(e.target.value);
                setError(null);
                setNotice(null);
              }}
              aria-describedby={describedBy('gif', 'gifMb')}
              aria-invalid={showInvalid('gifMb') || undefined}
              className={`${fieldClass} rtl:text-right`}
              dir="ltr"
              data-testid="community-uploads-gif-mb"
            />
            <span id={`${ids}-gif-help`} className="text-xs">
              {hint(view.defaults.gifMb)}
            </span>
            {showInvalid('gifMb') && (
              <span id={`${ids}-gif-error`} className="text-xs text-danger-fg" data-testid="community-uploads-gif-error">
                {rangeError}
              </span>
            )}
          </div>
        </fieldset>

        <LastChanged updatedAt={view.updatedAt} updatedBy={view.updatedBy} testId="community-uploads-last-changed" />
        <Footer
          canEdit={canEdit}
          readOnlyText={t('platformSettings.readOnly')}
          error={error}
          notice={notice}
          prefix="community-uploads"
        />
      </SettingsForm>

      <History entries={history} format={format} testId="community-uploads-history" />
      <RelatedSettings settingId="platform-community-uploads" />
    </HelpCard>
  );
}

/**
 * Collaborators on a video (AUN-958): how many other channels one can have, open invitations counted.
 * The API reads it on every invitation (30 s cache). Every admin role reads; settings:manage changes it.
 */
export function CollaboratorLimitSetting({
  view,
  history,
  save: saveLimit,
}: {
  view: CollaboratorLimitView;
  history: PlatformLimitsHistoryEntry[];
  save: (max: number) => Promise<ActionResult<CollaboratorLimitView>>;
}) {
  const { t, locale } = useLanguage();
  const refresh = useSettingsRefresh();
  const ids = useId();
  const canEdit = view.canEdit === true;
  const [text, setText] = useDraft('collaborators', 'max', localizeDigits(locale, view.max));
  const { busy, setBusy, error, setError, notice, setNotice } = useSaveState();
  const n = (value: number) => formatNumber(value, locale);
  const max = wholeInRange(text, view.range);
  const [attempted, setAttempted] = useState(false);
  const invalid = attempted && max === null;
  const rangeError = t('platformSettings.collaboratorLimitRangeError', { min: n(view.range.min), max: n(view.range.max) });

  const format = (entry: PlatformLimitsHistoryEntry) => {
    const side = (raw: string | null) => {
      const doc = parseJson(raw);
      return typeof doc?.max === 'number' ? n(doc.max) : '—';
    };
    return { from: side(entry.oldValue), to: side(entry.newValue) };
  };

  async function save(): Promise<boolean> {
    setAttempted(true);
    if (max === null) {
      setError(rangeError);
      document.getElementById(`${ids}-max`)?.focus();
      return false;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await saveLimit(max);
      if (!result.ok) {
        logger.warn('[platform-settings] Collaborator limit save failed', { status: result.status });
        setError(result.status === 401 ? t('errors.notAuthenticated') : t('platformSettings.collaboratorLimitSaveFailed'));
        return false;
      }
      setAttempted(false);
      setNotice(t('platformSettings.collaboratorLimitSaved'));
      refresh();
      return true;
    } catch (e) {
      logger.error('[platform-settings] Collaborator limit save request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('platformSettings.collaboratorLimitSaveFailed'));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <HelpCard
      help="platform-settings.collaborators"
      id={settingAnchorId('platform-collaborators')}
      className={`${cardClass} ${SETTING_SECTION_CLASS} mb-6`}
      aria-labelledby={`${ids}-title`}
      data-testid="collaborators-setting"
      data-max={view.max}
    >
      <h2 id={`${ids}-title`} className="text-lg font-semibold text-fg mb-1">
        {t('platformSettings.collaboratorLimitTitle')}
      </h2>
      <p className="text-sm text-fg-muted mb-4">{t('platformSettings.collaboratorLimitSubtitle')}</p>

      <SettingsForm id="collaborators" dirty={max !== view.max} busy={busy} canSave={canEdit} onSave={save}>
        <fieldset disabled={!canEdit || busy} className="grid gap-4 sm:grid-cols-2">
          <legend className="sr-only">{t('platformSettings.collaboratorLimitTitle')}</legend>
          <div data-setting="collaborators.max" className="flex flex-col gap-1 text-sm text-fg-muted">
            <SettingLabel htmlFor={`${ids}-max`} helpId="platform.collaborators.max">
              {t('platformSettings.collaboratorLimitMax')}
            </SettingLabel>
            <input
              id={`${ids}-max`}
              data-help="platform.collaborators.max"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setError(null);
                setNotice(null);
              }}
              aria-describedby={invalid ? `${ids}-help ${ids}-error` : `${ids}-help`}
              aria-invalid={invalid || undefined}
              className={`${fieldClass} rtl:text-right`}
              dir="ltr"
              data-testid="collaborators-max"
            />
            <span id={`${ids}-help`} className="text-xs">
              {t('platformSettings.collaboratorLimitHint', { min: n(view.range.min), max: n(view.range.max), defaultValue: n(view.default) })}
            </span>
            {invalid && (
              <span id={`${ids}-error`} className="text-xs text-danger-fg" data-testid="collaborators-max-error">
                {rangeError}
              </span>
            )}
          </div>
        </fieldset>

        <LastChanged updatedAt={view.updatedAt} updatedBy={view.updatedBy} testId="collaborators-last-changed" />
        <Footer canEdit={canEdit} readOnlyText={t('platformSettings.readOnly')} error={error} notice={notice} prefix="collaborators" />
      </SettingsForm>

      <History entries={history} format={format} testId="collaborators-history" />
      <RelatedSettings settingId="platform-collaborators" />
    </HelpCard>
  );
}
