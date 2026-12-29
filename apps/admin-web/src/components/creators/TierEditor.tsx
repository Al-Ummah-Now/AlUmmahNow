'use client';

import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AGENT_DEFAULT_LIMITS, CREATOR_TIER_BOUNDS, CREATOR_TIER_IDS, CREATOR_TIER_TEXT, localizeDigits, parseDigits, type CreatorTier, type TierLiveCapability } from '@al-ummah/shared-types';
import type { ActionResult, GovernedResult } from '@/lib/api/errors';
import { isUnexpectedFailure, tierActionMessage, TierChangeSent, tierEffect, tierFormPayload, tierToForm, validateTierForm, type TierField, type TierFormValues, type TierPayload, tierLabel, arabicMissing } from '@/lib/creator-tiers';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatCount, formatNumber, type MessageKey } from '@/i18n/translate';
import Link from '@/components/AppLink';
import { cardClass, fieldClass, linkClass } from '@/components/ui';
import { LocalizedFieldPair } from '@/components/localized/LocalizedFieldPair';
import { Chip, dangerButtonClass, smallButtonClass } from '@/components/content/parts';
import { pendingFor, type PendingRequest, type PendingRequests } from '@/lib/workflows';
import { logger } from '@/lib/logger-client';
import { reportError } from '@/lib/errors/reporter';
import { TierChangeDialog, confirmButtonClass } from './TierChangeDialog';
import { DefaultTierButton, type SetDefaultTierAction } from './DefaultTierButton';
import { useSentRequest } from '@/components/workflows/useSentRequest';
import { SentForApproval, WaitingForApproval } from '@/components/workflows/SentForApproval';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { NumberField } from '@/components/forms/NumberField';

import { EditorDialog, FormDialog, PageSave } from '@/components/settings';
import { HelpCard } from '@/components/help/HelpCard';
type Message = { kind: 'ok' | 'error'; text: string } | null;

/** Server actions (lib/api/creators saveCreatorTier / deleteCreatorTier), passed down from the page. */
export interface TierActions {
  save: (tier: TierPayload, create: boolean) => Promise<GovernedResult<unknown>>;
  remove: (id: string) => Promise<GovernedResult<unknown>>;
  /** Makes a tier (or 'none') the default, with Undo */
  setDefault?: SetDefaultTierAction;
  /** Reorders the tiers (rank), with Undo */
  reorder?: (ids: string[], opts?: { undo?: boolean }) => Promise<GovernedResult<{ previous: string[]; order: string[] }>>;
}
type Pending = 'save' | 'delete' | null;

const SHIPPED = new Set<string>(Object.values(CREATOR_TIER_IDS));


type NumberField = 'perHour' | 'perDay' | 'maxConcurrent' | 'captionMinutesMonth' | 'liveHoursMonth' | 'liveMaxConcurrent' | 'liveMaxStreamMinutes' | 'audioTracksPerVideo'
  | 'shortsExtractPerMonth' | 'shortsSuggestHoursPerMonth' | 'shortsSuggestAutoHoursPerMonth' | 'maxBatchFiles';

const HELP: Record<NumberField | 'maxChannels', MessageKey> = {
  perHour: 'creators.helpPerHour',
  perDay: 'creators.helpPerDay',
  maxConcurrent: 'creators.helpConcurrent',
  maxChannels: 'creators.helpChannels',
  captionMinutesMonth: 'creators.helpCaptions',
  audioTracksPerVideo: 'creators.helpAudioTracks',
  shortsExtractPerMonth: 'creators.helpShortsExtract',
  shortsSuggestHoursPerMonth: 'creators.helpShortsSuggest',
  shortsSuggestAutoHoursPerMonth: 'creators.helpShortsSuggestAuto',
  maxBatchFiles: 'creators.helpMaxBatchFiles',
  liveHoursMonth: 'creators.helpLiveHours',
  liveMaxConcurrent: 'creators.helpLiveConcurrent',
  liveMaxStreamMinutes: 'creators.helpLiveMaxMinutes',
};

/**
 * The Hidden switch of an existing tier: saves at once (audited by the tier save) and offers Undo. It sends
 * the stored tier with only `hidden` changed, so unsaved edits in the form are never saved with it. The
 * default tier cannot be hidden (the server refuses it too).
 */
function HiddenSwitch({ tier, canManage, isDefault, save, describedBy, onSent }: { tier: CreatorTier; canManage: boolean; isDefault: boolean; save: TierActions['save']; describedBy: string; onSent: (requestId: string) => void }) {
  const router = useRouter();
  const { t, locale } = useLanguage();
  const { run } = useUndoableAction();
  const [hidden, setHidden] = useState(tier.hidden);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = tierLabel(tier, locale);
  const send = async (value: boolean) => {
    const result = await save({ ...tierFormPayload(tierToForm(tier)), hidden: value }, false);
    if (result.ok === 'sent') throw new TierChangeSent(result.requestId);
    if (!result.ok) throw new HiddenFailure(result);
    setHidden(value);
    router.refresh();
    return value;
  };
  async function toggle(next: boolean) {
    // The switch moves at once (it is a switch, not a form field) and goes back if the save fails
    setHidden(next);
    setBusy(true);
    setError(null);
    try {
      await run({
        action: () => send(next),
        undo: async () => send(!next),
        message: t(next ? 'creators.tierHiddenOn' : 'creators.tierHiddenOff', { tier: name }),
        undoneMessage: t('creators.tierHiddenUndone'),
      });
    } catch (e) {
      if (e instanceof TierChangeSent) {
        setHidden(!next);
        onSent(e.requestId);
        return;
      }
      const result: ActionFailure | { ok: false; status: number } = e instanceof HiddenFailure ? e.result : { ok: false, status: 0 };
      logger.warn('[creators] Tier hidden switch failed', { id: tier.id, status: result.status, code: 'code' in result ? result.code : undefined });
      if (isUnexpectedFailure(result)) reportError(e instanceof Error ? e : new Error(String(e)), { kind: 'fetch', status: result.status, shown: true });
      setHidden(!next);
      setError(t(tierActionMessage(result)));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <label data-setting="tiers-limits.hidden" className="flex items-center gap-2 text-sm text-fg">
        <input
          type="checkbox"
          checked={hidden}
          disabled={!canManage || busy || (isDefault && !hidden)}
          aria-describedby={describedBy}
          onChange={(e) => void toggle(e.target.checked)}
          className="h-4 w-4 accent-accent"
          data-testid={`tier-${tier.id}-hidden`}
        />
        {t('creators.tierHidden')}
      </label>
      {error && <span role="alert" className="ps-6 text-xs text-danger-fg" data-testid={`tier-${tier.id}-hidden-error`}>{error}</span>}
    </>
  );
}

type ActionFailure = Extract<ActionResult<unknown>, { ok: false }>;

/** In the settings search, the switch that brings back the fields it hides (data-setting-reveals) */
const names = (fields: readonly string[]) => fields.map((f) => `tiers-limits.${f}`).join(' ');
const LIVE_FIELDS = names(['liveHoursMonth', 'liveMaxConcurrent', 'liveMaxStreamMinutes', 'liveChat', 'livePremieres', 'liveEvents']);
const LIMITED_FIELDS = names([
  'perHour', 'perDay', 'maxConcurrent', 'maxChannels', 'captionMinutesMonth', 'audioTracksPerVideo', 'shortsExtractPerMonth', 'shortsSuggestHoursPerMonth',
  'shortsSuggestAutoHoursPerMonth', 'maxFileMb', 'maxDurationMinutes', 'maxBatchFiles', 'live', 'importCountsAgainstLimits',
]);

class HiddenFailure extends Error {
  constructor(readonly result: ActionFailure) {
    super(`Tier hidden switch failed: ${result.status}`);
  }
}

/** One tier's limits, editable by admins (creators:manage); saved through admin-api with an audit row. Shown in a dialog, so its Save is the end of it. */
function TierForm({ tier, users, invites = 0, canManage: mayManage, actions, create = false, isDefault = false, pendingRequest, onDone }: { /** Saved, created or deleted: closes the dialog and says it on the page */ onDone: (text: string) => void; pendingRequest?: PendingRequest; tier?: CreatorTier; users: number; invites?: number; canManage: boolean; actions: TierActions; create?: boolean; isDefault?: boolean }) {
  const router = useRouter();
  const { t, locale } = useLanguage();
  const ids = useId();
  const [form, setForm] = useState<TierFormValues>(tierToForm(tier));
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [message, setMessage] = useState<Message>(null);
  // A new tier has no target to look up before it exists: its notice stays until the next one
  const [sent, send] = useSentRequest(create ? null : pendingRequest);
  // A change waiting for approval holds the tier: read only until it is decided
  const canManage = mayManage && !pendingRequest && (create || !sent);
  const key = create ? 'new' : tier?.id ?? '';
  const fixedUnlimited = tier?.id === CREATOR_TIER_IDS.unlimited;
  const errors = validateTierForm(form, { create });
  const shown = touched ? errors : {};
  const n = (value: number) => formatNumber(value, locale);
  const set = <K extends keyof TierFormValues>(field: K, value: TierFormValues[K]) => setForm((f) => ({ ...f, [field]: value }));

  function onSent(requestId: string) {
    send(requestId);
    // Nothing changed yet: the form goes back to the stored tier (a new one is kept in the request)
    setForm(tierToForm(tier));
    setTouched(false);
    router.refresh();
  }

  async function run(action: () => Promise<GovernedResult<unknown>>, ok: string) {
    setPending(null);
    setBusy(true);
    setMessage(null);
    let result: GovernedResult<unknown>;
    try {
      result = await action();
    } catch (error) {
      result = { ok: false, status: 0, error: error instanceof Error ? error.message : String(error) };
    }
    setBusy(false);
    if (result.ok === 'sent') return onSent(result.requestId);
    if (!result.ok) {
      logger.warn('[creators] Tier action failed', { id: key, status: result.status, code: result.code });
      if (isUnexpectedFailure(result)) reportError(new Error(`Creator tier action failed: ${result.status} ${result.code ?? ''}`.trim()), { kind: 'fetch', status: result.status, shown: true });
      setMessage({ kind: 'error', text: t(tierActionMessage(result)) });
      return;
    }
    router.refresh();
    onDone(ok);
  }

  const help = (field: TierField) => `${ids}-${field}-help`;
  const errorOf = (field: TierField) =>
    shown[field] ? (
      <span id={`${ids}-${field}-error`} className="text-xs text-danger-fg" data-testid={`tier-${key}-${field}-error`}>
        {t(shown[field]!.key, shown[field]!.params)}
      </span>
    ) : null;
  const errorText = (field: TierField) => (shown[field] ? t(shown[field]!.key, shown[field]!.params) : undefined);
  const described = (field: TierField) => [help(field), shown[field] ? `${ids}-${field}-error` : ''].filter(Boolean).join(' ');

  const number = (field: NumberField, label: string) => {
    const { min, max } = CREATOR_TIER_BOUNDS[field];
    return (
      <label data-setting={`tiers-limits.${field}`} className="flex flex-col gap-1 text-sm text-fg-muted">
        <span className="text-fg font-medium">{label}</span>
        <input
          type="text"
          inputMode="numeric"
          autoComplete="off"
          required
          value={Number.isFinite(form[field]) ? localizeDigits(locale, form[field]) : ''}
          disabled={!canManage}
          aria-invalid={shown[field] ? true : undefined}
          aria-describedby={described(field)}
          onChange={(e) => set(field, e.target.value.trim() === '' ? NaN : Number(parseDigits(e.target.value.trim())))}
          className={fieldClass}
          dir="ltr"
          data-testid={`tier-${key}-${field}`}
        />
        <span id={help(field)} className="text-xs">{t(HELP[field], { min: n(min), max: n(max) })}</span>
        {errorOf(field)}
      </label>
    );
  };

  const flag = (field: 'uploads' | 'channels' | 'requestable' | 'hidden' | TierLiveCapability, label: string, forcedOn: boolean, describedBy?: string) => (
    <label data-setting={`tiers-limits.${field}`} className="flex items-center gap-2 text-sm text-fg">
      <input
        type="checkbox"
        checked={forcedOn || form[field]}
        disabled={!canManage || forcedOn}
        aria-describedby={describedBy}
        onChange={(e) => set(field, e.target.checked)}
        className="h-4 w-4 accent-accent"
        data-testid={`tier-${key}-${field}`}
      />
      {label}
    </label>
  );

  const valid = Object.keys(errors).length === 0;

  return (
    <HelpCard as="form" help="tiers.editor"
      noValidate
      className="flex flex-col gap-4"
      aria-label={create ? t('creators.tierAdd') : tier && tierLabel(tier, locale)}
      data-testid={`tier-card-${key}`}
      onSubmit={(e) => {
        e.preventDefault();
        setTouched(true);
        if (!valid) return;
        if (create) void run(() => actions.save(tierFormPayload(form), true), t('creators.tierSaved'));
        else setPending('save');
      }}
    >
      {/* Why the card is read only, before its fields */}
      {mayManage && pendingRequest && !sent && <WaitingForApproval requestId={pendingRequest} testId={`tier-${key}-waiting`} />}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1 text-sm">
          <label data-setting="tiers-limits.unlimited" data-setting-reveals={`${LIMITED_FIELDS} ${LIVE_FIELDS}`} className="flex items-center gap-2 text-fg pt-6">
            <input
              type="checkbox"
              checked={form.unlimited}
              disabled={!canManage || fixedUnlimited}
              aria-describedby={`${ids}-unlimited-help`}
              onChange={(e) => set('unlimited', e.target.checked)}
              className="h-4 w-4 accent-accent"
              data-testid={`tier-${key}-unlimited`}
            />
            {t('creators.tierUnlimited')}
          </label>
          <span id={`${ids}-unlimited-help`} className="text-xs text-fg-muted">
            {fixedUnlimited ? t('creators.helpUnlimitedFixed') : t('creators.helpUnlimited')}
          </span>
        </div>
        {/* Both languages required (L10N rule); Translate fills one from the other for review */}
        <div className="sm:col-span-2 flex flex-col gap-4">
          <LocalizedFieldPair
            setting="tiers-limits.name"
            id={`tier-${key}-name-pair`}
            label={t('creators.tierName')}
            field="tiers.name"
            value={{ en: form.name, ar: form.nameAr }}
            onChange={(v) => setForm((f) => ({ ...f, name: v.en, nameAr: v.ar }))}
            maxLength={CREATOR_TIER_TEXT.name}
            disabled={!canManage}
            errors={{ en: errorText('name'), ar: errorText('nameAr') }}
            help={t('creators.helpNamePair')}
            inputTestIds={{ en: `tier-${key}-name`, ar: `tier-${key}-nameAr` }}
          />
          <LocalizedFieldPair
            setting="tiers-limits.description"
            id={`tier-${key}-description-pair`}
            label={t('creators.tierDescription')}
            field="tiers.description"
            value={{ en: form.description, ar: form.descriptionAr }}
            onChange={(v) => setForm((f) => ({ ...f, description: v.en, descriptionAr: v.ar }))}
            maxLength={CREATOR_TIER_TEXT.description}
            disabled={!canManage}
            errors={{ en: errorText('description'), ar: errorText('descriptionAr') }}
            help={t('creators.helpDescriptionPair')}
            inputTestIds={{ en: `tier-${key}-description`, ar: `tier-${key}-descriptionAr` }}
          />
        </div>
      </div>
      <fieldset className="flex flex-col gap-2 rounded border border-border p-4" data-testid={`tier-${key}-access`}>
        <legend className="px-1 text-sm font-medium text-fg">{t('creators.tierAccess')}</legend>
        {/* Each switch says in one line what it allows and what a user without it sees */}
        <div className="flex flex-col gap-3">
          {([
            ['uploads', 'creators.tierUploadsFlag', 'creators.helpUploadsFlag'],
            ['channels', 'creators.tierChannelsFlag', 'creators.helpChannelsFlag'],
          ] as const).map(([field, label, help]) => (
            <div key={field} className="flex flex-col gap-1">
              {flag(field, t(label), form.unlimited, `${ids}-${field}-help`)}
              <span id={`${ids}-${field}-help`} className="ps-6 text-xs text-fg-muted" data-testid={`tier-${key}-${field}-help`}>{t(help)}</span>
            </div>
          ))}
        </div>
        {form.unlimited && <span className="text-xs text-fg-muted">{t('creators.helpFlagsUnlimited')}</span>}
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1 text-sm">
          {flag('requestable', t('creators.tierRequestable'), false, `${ids}-requestable-help`)}
          <span id={`${ids}-requestable-help`} className="ps-6 text-xs text-fg-muted" data-testid={`tier-${key}-requestable-help`}>{t('creators.helpRequestable')}</span>
        </div>
        {/* Hidden (owner, 2026-11-19): a new tier sets it with Create; an existing tier switches it on its card */}
        {create && (
          <div className="flex flex-col gap-1 text-sm">
            {flag('hidden', t('creators.tierHidden'), false, `${ids}-hidden-help`)}
            <span id={`${ids}-hidden-help`} className="ps-6 text-xs text-fg-muted" data-testid={`tier-${key}-hidden-help`}>{t('creators.helpHidden')}</span>
          </div>
        )}
        {/* Rank is set by reordering the Rank list above (drag or move up/down), not typed here */}
      </div>
      {!form.unlimited && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {number('perHour', t('creators.tierPerHour'))}
          {number('perDay', t('creators.tierPerDay'))}
          {number('maxConcurrent', t('creators.tierConcurrent'))}
          <label data-setting="tiers-limits.maxChannels" className="flex flex-col gap-1 text-sm text-fg-muted">
            <span className="text-fg font-medium">{t('creators.tierChannels')}</span>
            <input
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={form.maxChannels == null ? '' : localizeDigits(locale, form.maxChannels)}
              placeholder={t('creators.tierChannelsHint')}
              disabled={!canManage}
              aria-invalid={shown.maxChannels ? true : undefined}
              aria-describedby={described('maxChannels')}
              onChange={(e) => set('maxChannels', e.target.value.trim() === '' ? null : Number(parseDigits(e.target.value.trim())))}
              className={fieldClass}
              dir="ltr"
              data-testid={`tier-${key}-maxChannels`}
            />
            <span id={help('maxChannels')} className="text-xs">
              {t(HELP.maxChannels, { min: n(CREATOR_TIER_BOUNDS.maxChannels.min), max: n(CREATOR_TIER_BOUNDS.maxChannels.max) })}
            </span>
            {errorOf('maxChannels')}
          </label>
          {number('captionMinutesMonth', t('creators.tierCaptions'))}
          {number('audioTracksPerVideo', t('creators.tierAudioTracks'))}
          {number('shortsExtractPerMonth', t('creators.tierShortsExtract'))}
          {number('shortsSuggestHoursPerMonth', t('creators.tierShortsSuggest'))}
          {number('shortsSuggestAutoHoursPerMonth', t('creators.tierShortsSuggestAuto'))}
        </div>
      )}
      {!form.unlimited && (
        // Upload limits (#1429): what one upload may be. Empty size or length = no limit
        <fieldset className="flex flex-col gap-3 border-t border-border pt-4" data-testid={`tier-${key}-upload-limits`}>
          <legend className="pe-3 text-fg font-medium text-sm">{t('creators.tierUploadLimits')}</legend>
          <div className="grid gap-4 sm:grid-cols-3">
            {([
              ['maxFileMb', 'creators.tierMaxFileMb', 'creators.helpMaxFileMb'],
              ['maxDurationMinutes', 'creators.tierMaxDuration', 'creators.helpMaxDuration'],
            ] as const).map(([field, label, helpKey]) => (
              <label key={field} data-setting={`tiers-limits.${field}`} className="flex flex-col gap-1 text-sm text-fg-muted">
                <span className="text-fg font-medium">{t(label)}</span>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  value={form[field] == null || !Number.isFinite(form[field]) ? '' : localizeDigits(locale, form[field])}
                  placeholder={t('creators.tierChannelsHint')}
                  disabled={!canManage}
                  aria-invalid={shown[field] ? true : undefined}
                  aria-describedby={described(field)}
                  onChange={(e) => {
                    const text = e.target.value.trim();
                    const value = Number(parseDigits(text));
                    // Not a number (a letter typed): the field keeps what it had
                    if (text === '') set(field, null);
                    else if (Number.isFinite(value)) set(field, value);
                  }}
                  className={fieldClass}
                  dir="ltr"
                  data-testid={`tier-${key}-${field}`}
                />
                <span id={help(field)} className="text-xs">
                  {t(helpKey, { min: n(CREATOR_TIER_BOUNDS[field].min), max: n(CREATOR_TIER_BOUNDS[field].max) })}
                </span>
                {errorOf(field)}
              </label>
            ))}
            {number('maxBatchFiles', t('creators.tierMaxBatchFiles'))}
          </div>
        </fieldset>
      )}
      <fieldset className="flex flex-col gap-3 border-t border-border pt-4" data-testid={`tier-${key}-live`}>
        <legend className="pe-3 text-fg font-medium text-sm">{t('creators.tierLive')}</legend>
        {form.unlimited ? (
          <p className="text-xs text-fg-muted" data-testid={`tier-${key}-live-unlimited`}>{t('creators.helpLiveUnlimited')}</p>
        ) : (
          <>
            <div data-setting="tiers-limits.live" data-setting-reveals={LIVE_FIELDS} className="flex flex-col gap-1 text-sm">
              <label className="flex items-center gap-2 text-fg">
                <input
                  type="checkbox"
                  checked={form.live}
                  disabled={!canManage}
                  aria-describedby={`${ids}-live-help`}
                  onChange={(e) => set('live', e.target.checked)}
                  className="h-4 w-4 accent-accent"
                  data-testid={`tier-${key}-liveAllowed`}
                />
                {t('creators.tierLiveAllowed')}
              </label>
              <span id={`${ids}-live-help`} className="text-xs text-fg-muted">{t('creators.helpLive')}</span>
            </div>
            {form.live && (
              <>
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {number('liveHoursMonth', t('creators.tierLiveHours'))}
                  {number('liveMaxConcurrent', t('creators.tierLiveConcurrent'))}
                  {number('liveMaxStreamMinutes', t('creators.tierLiveMaxMinutes'))}
                </div>
                {/* Wiki E17 §3.2: what live includes on this tier */}
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid={`tier-${key}-live-capabilities`}>
                  {([
                    ['liveChat', 'creators.tierLiveChat', 'creators.helpLiveChat'],
                    ['livePremieres', 'creators.tierPremieres', 'creators.helpPremieres'],
                    ['liveEvents', 'creators.tierEventTags', 'creators.helpEventTags'],
                  ] as const).map(([field, label, help]) => (
                    <div key={field} className="flex flex-col gap-1">
                      {flag(field, t(label), false, `${ids}-${field}-help`)}
                      <span id={`${ids}-${field}-help`} className="ps-6 text-xs text-fg-muted">{t(help)}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </>
        )}
      </fieldset>
      {/* Channel design (wiki AUN-CHANNEL-DESIGN CD-D1): implied on unlimited tiers */}
      <fieldset className="flex flex-col gap-3 border-t border-border pt-4" data-testid={`tier-${key}-channel-design`}>
        <legend className="pe-3 text-fg font-medium text-sm">{t('creators.tierChannelDesign')}</legend>
        <div data-setting="tiers-limits.channelDesign" className="flex flex-col gap-1 text-sm">
          <label className="flex items-center gap-2 text-fg">
            <input
              type="checkbox"
              checked={form.unlimited || form.channelDesign}
              disabled={!canManage || form.unlimited}
              aria-describedby={`${ids}-design-help`}
              onChange={(e) => set('channelDesign', e.target.checked)}
              className="h-4 w-4 accent-accent"
              data-testid={`tier-${key}-channelDesign`}
            />
            {t('creators.tierChannelDesignAllowed')}
          </label>
          <span id={`${ids}-design-help`} className="text-xs text-fg-muted">{t('creators.helpChannelDesign')}</span>
        </div>
      </fieldset>
      {/* Agent access (wiki AUN-AGENTS §6.4): on unlimited tiers too, never implied; empty limits take the defaults */}
      <fieldset className="flex flex-col gap-3 border-t border-border pt-4" data-testid={`tier-${key}-agents`}>
        <legend className="pe-3 text-fg font-medium text-sm">{t('creators.tierAgents')}</legend>
        <div data-setting="tiers-limits.agentAccess" data-setting-reveals="tiers-limits.agentRequestsPerMinute tiers-limits.agentWritesPerDay" className="flex flex-col gap-1 text-sm">
          <label className="flex items-center gap-2 text-fg">
            <input
              type="checkbox"
              checked={form.agentAccess}
              disabled={!canManage}
              aria-describedby={`${ids}-agents-help`}
              onChange={(e) => set('agentAccess', e.target.checked)}
              className="h-4 w-4 accent-accent"
              data-testid={`tier-${key}-agentAccess`}
            />
            {t('creators.tierAgentsAllowed')}
          </label>
          <span id={`${ids}-agents-help`} className="text-xs text-fg-muted">{t('creators.helpAgents')}</span>
        </div>
        {form.agentAccess && (
          <div className="grid gap-4 sm:grid-cols-2">
            {([
              ['agentRequestsPerMinute', 'creators.tierAgentRequests', 'creators.helpAgentRequests', AGENT_DEFAULT_LIMITS.requestsPerMinute],
              ['agentWritesPerDay', 'creators.tierAgentWrites', 'creators.helpAgentWrites', AGENT_DEFAULT_LIMITS.writesPerDay],
            ] as const).map(([field, label, helpKey, fallback]) => (
              <label key={field} data-setting={`tiers-limits.${field}`} className="flex flex-col gap-1 text-sm text-fg-muted">
                <span className="text-fg font-medium">{t(label)}</span>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  value={form[field] == null ? '' : localizeDigits(locale, form[field])}
                  placeholder={t('creators.tierAgentDefault', { value: n(fallback) })}
                  disabled={!canManage}
                  aria-invalid={shown[field] ? true : undefined}
                  aria-describedby={described(field)}
                  onChange={(e) => set(field, e.target.value.trim() === '' ? null : Number(parseDigits(e.target.value.trim())))}
                  className={fieldClass}
                  dir="ltr"
                  data-testid={`tier-${key}-${field}`}
                />
                <span id={help(field)} className="text-xs">
                  {t(helpKey, { value: n(fallback), min: n(CREATOR_TIER_BOUNDS[field].min), max: n(CREATOR_TIER_BOUNDS[field].max) })}
                </span>
                {errorOf(field)}
              </label>
            ))}
          </div>
        )}
      </fieldset>
      {form.unlimited ? (
        // Unlimited tiers have no limits to count against: a sentence, not a switch that can't be used
        <p className="text-sm text-fg-muted" data-testid={`tier-${key}-imports-help`}>{t('creators.helpImportsUnlimited')}</p>
      ) : (
        <div data-setting="tiers-limits.importCountsAgainstLimits" className="flex flex-col gap-1 text-sm">
          <label className="flex items-center gap-2 text-fg">
            <input
              type="checkbox"
              role="switch"
              checked={form.importCountsAgainstLimits}
              disabled={!canManage}
              aria-describedby={`${ids}-imports-help`}
              onChange={(e) => set('importCountsAgainstLimits', e.target.checked)}
              className="h-4 w-4 accent-accent"
              data-testid={`tier-${key}-importCountsAgainstLimits`}
            />
            {t('creators.tierImportsCount')}
          </label>
          <span id={`${ids}-imports-help`} className="text-xs text-fg-muted" data-testid={`tier-${key}-imports-help`}>
            {t('creators.helpImportsCount')}
          </span>
        </div>
      )}
      {sent && <SentForApproval requestId={sent} testId={`tier-${key}-sent`} />}
      <p role="status" aria-live="polite" className="text-sm min-h-5" data-testid={`tier-${key}-status`}>
        {message && <span className={message.kind === 'ok' ? 'text-success-fg' : 'text-danger-fg'}>{message.text}</span>}
      </p>
      {!create && tier && (
        <TierChangeDialog
          open={pending !== null}
          title={pending === 'delete' ? t('creators.tierDeleteTitle', { name: tierLabel(tier, locale) }) : t('creators.tierSaveTitle', { name: tierLabel(tier, locale) })}
          body={pending === 'delete' ? t('creators.tierDeleteBody') : `${(users === 1 ? t('creators.tierSaveBodyOne') : t('creators.tierSaveBody', { count: n(users) }))} ${tierEffect(form, t, locale)}`}
          confirmLabel={pending === 'delete' ? t('creators.tierDelete') : t('creators.tierSave')}
          danger={pending === 'delete'}
          testId={`tier-${key}-confirm`}
          onCancel={() => setPending(null)}
          onConfirm={() =>
            void (pending === 'delete'
              ? run(() => actions.remove(tier.id), t('creators.tierDeleted'))
              // Hidden has its own switch (saved at once): Save keeps the stored value, never the form's stale copy
              : run(() => actions.save({ ...tierFormPayload(form), hidden: tier?.hidden ?? form.hidden }, false), t('creators.tierSaved')))
          }
        />
      )}
      {canManage && (
        // Save / Create tier last, at the end edge; Delete and why it is blocked before it
        <PageSave row className="justify-end">
          {!create && tier && !SHIPPED.has(tier.id) && (
            <button
              type="button"
              className={dangerButtonClass}
              disabled={busy || users > 0 || invites > 0 || isDefault}
              aria-describedby={users > 0 || invites > 0 || isDefault ? `${ids}-delete-blocked` : undefined}
              onClick={() => setPending('delete')}
              data-testid={`tier-${key}-delete`}
            >
              {t('creators.tierDelete')}
            </button>
          )}
          {/* Owner rule: a tier users, pending invites or new sign-ups (the default) depend on cannot be deleted; say why and where to go */}
          {!create && tier && !SHIPPED.has(tier.id) && (users > 0 || invites > 0 || isDefault) && (
            <span id={`${ids}-delete-blocked`} className="flex flex-col gap-0.5 text-xs text-fg-muted" data-testid={`tier-${key}-delete-blocked`}>
              {isDefault && <span data-testid={`tier-${key}-is-default`}>{t('creators.tierIsDefault')}</span>}
              {users > 0 && (
                <span data-testid={`tier-${key}-in-use`}>
                  {users === 1 ? t('creators.tierInUseOne') : t('creators.tierInUseCount', { count: n(users) })}{' '}
                  <Link href={`/users?tier=${encodeURIComponent(tier.id)}`} className={`${linkClass} underline`} data-testid={`tier-${key}-users-link`}>
                    {t('creators.tierShowUsers')}
                  </Link>
                </span>
              )}
              {invites > 0 && (
                <span data-testid={`tier-${key}-invites`}>
                  {invites === 1 ? t('creators.tierInvitesOne') : t('creators.tierInvitesCount', { count: n(invites) })}{' '}
                  <Link href="/users/invites" className={`${linkClass} underline`} data-testid={`tier-${key}-invites-link`}>
                    {t('creators.tierShowInvites')}
                  </Link>
                </span>
              )}
            </span>
          )}
          <button type="submit" className={`${confirmButtonClass}`} disabled={busy} data-testid={`tier-${key}-save`}>
            {busy ? t('creators.saving') : create ? t('creators.tierCreate') : t('creators.tierSave')}
          </button>
        </PageSave>
      )}
    </HelpCard>
  );
}

/** One tier on the page: what it allows, and the button that opens its limits in a dialog. */
function TierCard({ opensForSearch, ...props }: Omit<React.ComponentProps<typeof TierForm>, 'onDone' | 'create'> & { /** A limit found by the settings search opens in this tier's dialog */ opensForSearch: boolean }) {
  const { tier, canManage, pendingRequest, isDefault = false, actions } = props;
  const router = useRouter();
  const { t, locale } = useLanguage();
  const ids = useId();
  const [sent, send] = useSentRequest(pendingRequest);
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  if (!tier) return null;
  return (
    <HelpCard help="tiers.editor" className={`${cardClass} flex flex-col items-start gap-3`} data-testid={`tier-summary-${tier.id}`}>
      <p className="text-sm text-fg-muted" data-testid={`tier-${tier.id}-effect`}>{tierEffect(tier, t, locale)}</p>
      {canManage && pendingRequest && !sent && <WaitingForApproval requestId={pendingRequest} testId={`tier-${tier.id}-summary-waiting`} />}
      {sent && <SentForApproval requestId={sent} testId={`tier-${tier.id}-summary-sent`} />}
      {/* Switches at once, with Undo in a toast: on the page, because a toast cannot be reached under an open dialog */}
      <div className="flex flex-col gap-1 text-sm">
        <HiddenSwitch
          tier={tier}
          canManage={canManage && !pendingRequest && !sent}
          isDefault={isDefault}
          save={actions.save}
          describedBy={`${ids}-hidden-help`}
          onSent={(requestId) => {
            send(requestId);
            router.refresh();
          }}
        />
        <span id={`${ids}-hidden-help`} className="ps-6 text-xs text-fg-muted" data-testid={`tier-${tier.id}-hidden-help`}>{t(isDefault ? 'creators.helpHiddenDefault' : 'creators.helpHidden')}</span>
      </div>
      <p role="status" aria-live="polite" className="text-sm text-success-fg empty:hidden" data-testid={`tier-${tier.id}-notice`}>{notice}</p>
      <button type="button" className={smallButtonClass} aria-haspopup="dialog" data-setting-opens={opensForSearch ? 'tiers-limits' : undefined} onClick={() => { setNotice(null); setOpen(true); }} data-testid={`tier-${tier.id}-open`}>
        {t(canManage ? 'creators.tierEdit' : 'creators.tierView')}
      </button>
      {open && (
        <EditorDialog title={tierLabel(tier, locale)} testId={`tier-${tier.id}`} wide onClose={() => setOpen(false)}>
          <TierForm {...props} canManage={canManage && !sent} onDone={(text) => { setOpen(false); setNotice(text); }} />
        </EditorDialog>
      )}
    </HelpCard>
  );
}

export function TierEditor({ tiers, counts, invites = {}, defaultTierId, canManage, actions, pending = {} }: { /** Open change requests by target (creator-tier:<id>, creator-tiers:setDefault) */ pending?: PendingRequests; tiers: CreatorTier[]; counts: Record<string, number>; invites?: Record<string, number>; defaultTierId?: string; canManage: boolean; actions: TierActions }) {
  const { t, locale } = useLanguage();
  const [created, setCreated] = useState<string | null>(null);
  // The search names a limit, not a tier: new accounts' tier first, else the first tier that has limits at all
  const searched = (tiers.find((x) => x.id === defaultTierId && !x.unlimited) ?? tiers.find((x) => !x.unlimited) ?? tiers[0])?.id;
  return (
    <div className="flex flex-col gap-6">
      {tiers.map((tier) => (
        <section key={tier.id} id={`tier-${tier.id}`} aria-labelledby={`tier-${tier.id}-title`} className="scroll-mt-6">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <h2 id={`tier-${tier.id}-title`} className="text-lg font-semibold text-fg">{tierLabel(tier, locale)}</h2>
            {tier.hidden && <Chip help="tiers.hidden" tone="neutral" testId={`tier-${tier.id}-hidden-chip`}>{t('creators.hiddenChip')}</Chip>}
            {arabicMissing(tier) && (
              <Chip help="tiers.arabic-missing" tone="warn" testId={`tier-${tier.id}-arabic-missing`}>
                {t('creators.arabicMissing')}
              </Chip>
            )}
            <Chip help="tiers.users" tone={tier.unlimited ? 'info' : 'good'} testId={`tier-${tier.id}-users`}>
              {formatCount(counts[tier.id] ?? 0, 'user', locale)}
            </Chip>
            {tier.id === defaultTierId ? (
              <Chip help="tiers.default-chip" tone="info" testId={`tier-${tier.id}-default`}>{t('creators.tierDefaultChip')}</Chip>
            ) : (
              // A hidden tier cannot be the default (every new account gets the default): show it first
              canManage && actions.setDefault && !tier.hidden && (
                <DefaultTierButton tierId={tier.id} tierName={tierLabel(tier, locale)} label={t('creators.tierSetDefault')} setDefault={actions.setDefault} testId={`tier-${tier.id}-set-default`} pendingRequest={pendingFor(pending, 'creator-tiers:setDefault')} />
              )
            )}
          </div>
          <TierCard tier={tier} opensForSearch={tier.id === searched} users={counts[tier.id] ?? 0} invites={invites[tier.id] ?? 0} canManage={canManage} actions={actions} isDefault={tier.id === defaultTierId} pendingRequest={pendingFor(pending, `creator-tier:${tier.id}`)} />
        </section>
      ))}
      {canManage && (
        <div className="flex flex-wrap items-center gap-3">
          <FormDialog label={t('creators.tierAdd')} title={t('creators.tierAdd')} testId="tier-new" wide>
            {(close) => <TierForm users={0} canManage={canManage} actions={actions} create onDone={(text) => { close(); setCreated(text); }} />}
          </FormDialog>
          <p role="status" aria-live="polite" className="text-sm text-success-fg" data-testid="tier-new-notice">{created}</p>
        </div>
      )}
    </div>
  );
}

