'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  MOBILE_APP_ROLES,
  PLAY_INTEGRITY_KEY_PROBLEM_PATH,
  mobileAppsSaveSchema,
  CI_ANDROID_CERT_PROBLEM,
  type MobileAppsEnvironment,
  appleAppSiteAssociation,
  assetLinks,
  publicAttestationConfig,
  shortLinksAppleAppSiteAssociation,
  shortLinksAssetLinks,
  type MobileAppRole,
  type MobileAppsSettings,
} from '@al-ummah/shared-types';
import { saveMobileApps, type MobileAppsChange, type MobileAppsView } from '@/lib/api/admin';
import { useLanguage } from '@/i18n/I18nProvider';
import { type MessageKey } from '@/i18n/translate';
import { ErrorAlert, cardClass, fieldClass, linkClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';
import { Select } from '@/components/select/Select';

import { LocalTime } from '@/components/LocalTime';
import { PageSave, RelatedSettings, SETTING_SECTION_CLASS, settingAnchorId } from '@/components/settings';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { HelpTip } from '@/components/help/HelpTip';
import { PriorityTabs } from '@/components/PriorityTabs';
import { PAGE_TAB_CLASSES } from '@/components/PageTabs';
import { TabMark, type TabMarkKind } from '@/components/TabMark';
import { PLAY_INTEGRITY_KEY_ANCHOR, PlayIntegrityKeyPanel } from './PlayIntegrityKeyPanel';
import { MOBILE_APPS_TABS, changedTabs, errorTabToShow, tabFromLocation, tabHref, tabsWithProblems, type MobileAppsTab } from './tabs';
import { pageBrand } from '@/lib/brand';

const TAB_LABEL: Record<MobileAppsTab, MessageKey> = {
  apple: 'mobileApps.tabApple',
  android: 'mobileApps.tabAndroid',
  attestation: 'mobileApps.tabAttestation',
  files: 'mobileApps.tabFiles',
  history: 'mobileApps.tabHistory',
};

const ROLE_LABEL: Record<MobileAppRole, MessageKey> = {
  viewer: 'mobileApps.roleViewer',
  studio: 'mobileApps.roleStudio',
  admin: 'mobileApps.roleAdmin',
};

/** Form state: fingerprints and client ids edited as text, one per line. */
interface Draft {
  teamId: string;
  apple: { role: MobileAppRole; bundleId: string }[];
  appClipBundleId: string;
  appAttest: boolean;
  appAttestEnvironment: 'production' | 'development';
  android: { role: MobileAppRole; packageName: string; fingerprints: string }[];
  playIntegrity: boolean;
  cloudProjectNumber: string;
  enforceClientIds: string;
}

const lines = (text: string) =>
  text
    .split(/[\n,]+/)
    .map((l) => l.trim())
    .filter(Boolean);

function toDraft(s: MobileAppsSettings): Draft {
  return {
    teamId: s.apple.teamId,
    apple: s.apple.apps.map((a) => ({ ...a })),
    appClipBundleId: s.apple.appClipBundleId ?? '',
    appAttest: s.apple.appAttest.enabled,
    appAttestEnvironment: s.apple.appAttest.environment,
    android: s.android.apps.map((a) => ({ role: a.role, packageName: a.packageName, fingerprints: a.sha256Fingerprints.join('\n') })),
    playIntegrity: s.android.playIntegrity.enabled,
    cloudProjectNumber: s.android.playIntegrity.cloudProjectNumber,
    enforceClientIds: s.attestation.enforceClientIds.join('\n'),
  };
}

function toSettings(d: Draft): MobileAppsSettings {
  return {
    apple: {
      teamId: d.teamId.trim().toUpperCase(),
      apps: d.apple.filter((a) => a.bundleId.trim()).map((a) => ({ role: a.role, bundleId: a.bundleId.trim() })),
      appClipBundleId: d.appClipBundleId.trim(),
      appAttest: { enabled: d.appAttest, environment: d.appAttestEnvironment },
    },
    android: {
      apps: d.android.filter((a) => a.packageName.trim()).map((a) => ({ role: a.role, packageName: a.packageName.trim(), sha256Fingerprints: lines(a.fingerprints) })),
      playIntegrity: { enabled: d.playIntegrity, cloudProjectNumber: d.cloudProjectNumber.trim() },
    },
    attestation: { enforceClientIds: lines(d.enforceClientIds) },
  };
}

/**
 * Field path ("apple.teamId", "android.apps.0.sha256Fingerprints.1") → the first problem on it.
 * `playIntegrityKey`: Play Integrity has a key it can use (admin-api checks it again on save).
 */
function problemsOf(settings: MobileAppsSettings, playIntegrityKey: boolean, environment: MobileAppsEnvironment): Map<string, string> {
  const parsed = mobileAppsSaveSchema({ playIntegrityKey, environment }).safeParse(settings);
  const out = new Map<string, string>();
  if (parsed.success) return out;
  for (const issue of parsed.error.issues) {
    const path = issue.path.join('.');
    if (!out.has(path)) out.set(path, issue.message);
  }
  return out;
}

export function MobileAppsForm({
  state,
  history,
  canEdit,
  siteUrl,
  shortLinkUrl = null,
  canManageKey = false,
}: {
  state: MobileAppsView;
  history: MobileAppsChange[];
  canEdit: boolean;
  siteUrl: string | null;
  shortLinkUrl?: string | null;
  /** Super admins set, test and remove the Play Integrity key */
  canManageKey?: boolean;
}) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const ids = useId();
  const [draft, setDraft] = useState<Draft>(() => toDraft(state.settings));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showProblems, setShowProblems] = useState(false);

  // The tab is in the URL (?tab=, or the section a ?focus= / #hash names), so it is a link and back/forward move
  // between tabs. A tab press pushes a history entry without a navigation: the page and the draft stay as they are.
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const search = searchParams.toString();
  const [hash, setHash] = useState('');
  useEffect(() => {
    const read = () => setHash(window.location.hash);
    read();
    window.addEventListener('hashchange', read);
    window.addEventListener('popstate', read);
    return () => {
      window.removeEventListener('hashchange', read);
      window.removeEventListener('popstate', read);
    };
  }, []);
  const tab = tabFromLocation(search, hash);
  const goTo = useCallback(
    (next: MobileAppsTab) => {
      if (next === tabFromLocation(window.location.search, window.location.hash)) return;
      logger.debug('[mobile-apps] Tab', { from: tab, to: next });
      window.history.pushState(null, '', tabHref(pathname, window.location.search, next));
      setHash('');
    },
    [pathname, tab],
  );
  const panelRef = useRef<HTMLDivElement>(null);
  /**
   * Set by a save with problems to the tab it opened: once that tab shows, its first marked field takes the focus
   * (once; later tab changes leave the focus alone)
   */
  const [focusProblemOn, setFocusProblemOn] = useState<MobileAppsTab | null>(null);
  useEffect(() => {
    if (!focusProblemOn || focusProblemOn !== tab) return;
    setFocusProblemOn(null);
    panelRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [focusProblemOn, tab]);

  const settings = useMemo(() => toSettings(draft), [draft]);
  // Unknown key state (it could not be read): admin-api decides on save
  const keyUsable = state.playIntegrityKey ? state.playIntegrityKey.source !== null : true;
  const problems = useMemo(() => problemsOf(settings, keyUsable, state.environment), [settings, keyUsable, state.environment]);
  const aasa = useMemo(() => (problems.size ? null : appleAppSiteAssociation(settings)), [settings, problems]);
  const links = useMemo(() => (problems.size ? null : assetLinks(settings)), [settings, problems]);
  const shortAasa = useMemo(() => (problems.size ? null : shortLinksAppleAppSiteAssociation(settings)), [settings, problems]);
  const shortLinks = useMemo(() => (problems.size ? null : shortLinksAssetLinks(settings)), [settings, problems]);
  const attestation = useMemo(() => publicAttestationConfig(settings), [settings]);
  const saved = useMemo(() => toSettings(toDraft(state.settings)), [state.settings]);
  const dirty = JSON.stringify(settings) !== JSON.stringify(saved);
  const unsavedTabs = changedTabs(saved, settings);
  const problemTabs = showProblems ? tabsWithProblems(problems.keys()) : [];
  const disabled = !canEdit || busy;

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const problem = (path: string) => (showProblems ? problems.get(path) : undefined);
  const androidProblem = (i: number) => {
    if (!showProblems) return undefined;
    for (const [path, message] of problems) if (path.startsWith(`android.apps.${i}.`)) return message;
    return undefined;
  };

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!canEdit || !dirty) return;
    setShowProblems(true);
    setError(null);
    setNotice(null);
    if (problems.size) {
      setError(t('mobileApps.fixProblems'));
      // The first problem may be on another tab: show it (the current tab first, when it has one)
      const target = errorTabToShow(tab, problems.keys());
      logger.debug('[mobile-apps] Save blocked by problems', { tabs: tabsWithProblems(problems.keys()), target });
      if (target) {
        goTo(target);
        setFocusProblemOn(target);
      }
      return;
    }
    setBusy(true);
    try {
      const result = await saveMobileApps(settings);
      if (!result.ok) {
        logger.warn('[mobile-apps] Save failed', { status: result.status });
        setError(result.status === 401 ? t('errors.notAuthenticated') : result.status === 403 ? t('mobileApps.readOnly') : t('mobileApps.saveFailed'));
        return;
      }
      setShowProblems(false);
      setNotice(t('mobileApps.saved'));
      router.refresh();
    } catch (e) {
      logger.error('[mobile-apps] Save request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('mobileApps.saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Lists (fingerprints, client ids) grow with their lines so no value is cut at the box's edge
   * (field-sizing: content; a browser without it gets rows for the lines it has, and scrolls past that).
   * contain: inline-size keeps the width the column's: field-sizing alone sizes it to the longest line,
   * which pushed a phone page sideways.
   */
  const growClass = '[field-sizing:content] [contain:inline-size] min-h-[4.5rem]';
  const growRows = (value: string) => Math.max(3, value.split('\n').length + 1);
  const label = 'block text-sm font-medium text-fg mb-1';
  /** A field's label with its "?" beside it (the "?" stays outside the <label>, see HelpTip) */
  const labelRow = 'flex items-center mb-1';
  const labelText = 'text-sm font-medium text-fg';
  /**
   * The columns of an app list, each with its "?": the App picker and the id beside it. On a phone the id
   * wraps under the picker, so the two names sit side by side above the rows.
   */
  const listHeader = (platform: 'apple' | 'android', idColumn: MessageKey) => (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-2 text-sm text-fg-muted" data-testid={`mobile-apps-${platform}-columns`}>
      <span className="inline-flex items-center sm:w-40">
        {t('mobileApps.appRole')}
        {platform === 'apple' ? <HelpTip id="mobile.apple.appRole" /> : <HelpTip id="mobile.android.appRole" />}
      </span>
      <span className="inline-flex items-center">
        {t(idColumn)}
        {platform === 'apple' ? <HelpTip id="mobile.apple.bundleId" /> : <HelpTip id="mobile.android.packageName" />}
      </span>
    </div>
  );
  const hint = 'block text-sm text-fg-muted mt-1';
  const errorText = 'block text-sm text-danger-fg mt-1';
  const check = 'mt-1 h-4 w-4 shrink-0 accent-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-focus';
  const smallButton = 'text-sm px-3 py-1.5 rounded border border-border bg-surface-2 hover:bg-surface-hover text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-focus aun-disabled-secondary';
  /** A tab's mark (and More's, for the tabs in its menu): the shared TabMark */
  const tabMark = (mark: TabMarkKind, id: string) =>
    mark ? <TabMark mark={mark} id={id} testIdPrefix="mobile-apps" problemLabel={t('mobileApps.tabProblem')} unsavedLabel={t('mobileApps.tabUnsaved')} /> : undefined;
  const served = (on: boolean, testId: string) => (
    <Tip help="mobile-apps.served"
      data-testid={testId}
      data-served={on}
      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium border ${on ? 'border-transparent bg-chip-resolved-bg text-chip-resolved-fg' : 'border-border text-fg-muted bg-surface-2'}`}
    >
      {on ? t('mobileApps.served') : t('mobileApps.notServed')}
    </Tip>
  );

  /**
   * One published file: its path with Served or Not served always beside it (the path wraps on its own
   * hyphens, the badge never moves under it), then its contents. Long lines (fingerprints, URLs) wrap
   * inside the box (pre-wrap + break-all keeps the indentation), so nothing is cut at the edge and the
   * page never scrolls sideways.
   */
  type PublishedFile = { name: string; doc: unknown; testId: string; statusTestId: string };
  const fileBlock = (baseUrl: string | null | undefined, file: PublishedFile) => (
    <div key={file.name} className="min-w-0">
      <div className="flex items-start justify-between gap-2 mb-1">
        <p className="min-w-0 text-sm font-medium text-fg [overflow-wrap:anywhere]" dir="ltr" data-testid={`${file.statusTestId}-path`}>
          {baseUrl ? (
            <a className={linkClass} href={`${baseUrl}/.well-known/${file.name}`} target="_blank" rel="noreferrer">
              /.well-known/{file.name}
            </a>
          ) : (
            <>/.well-known/{file.name}</>
          )}
        </p>
        <span className="shrink-0">{served(!!file.doc, file.statusTestId)}</span>
      </div>
      {file.doc ? (
        <pre data-help-exempt="a file's contents, inside its card" className="max-h-72 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-all rounded border border-border bg-surface-2 p-3 text-xs text-fg" dir="ltr" tabIndex={0} data-testid={file.testId}>
          {JSON.stringify(file.doc, null, 2)}
        </pre>
      ) : (
        <p className="rounded border border-dashed border-border p-3 text-sm text-fg-muted" data-testid={file.testId}>{t('mobileApps.fileEmpty')}</p>
      )}
    </div>
  );

  return (
    <form data-unsaved-changes={dirty} onSubmit={save} noValidate className="space-y-6" data-testid="mobile-apps-form" data-default={state.isDefault}>
      {/* One row of tabs (PriorityTabs: the tabs that fit, the rest under More, so a phone never scrolls sideways) */}
      <PriorityTabs
        label={t('mobileApps.tabsLabel')}
        testId="mobile-apps-tabs"
        tabTestIdPrefix="mobile-apps-tab-"
        {...PAGE_TAB_CLASSES}
        className="border-b border-border"
        onSelect={(id) => goTo(id as MobileAppsTab)}
        currentButtons
        moreExtra={(hidden) => tabMark(hidden.some((id) => problemTabs.includes(id as MobileAppsTab)) ? 'problem' : hidden.some((id) => unsavedTabs.includes(id as MobileAppsTab)) ? 'unsaved' : null, 'more')}
        tabs={MOBILE_APPS_TABS.map((id) => {
          const mark = problemTabs.includes(id) ? 'problem' : unsavedTabs.includes(id) ? 'unsaved' : null;
          return {
            id,
            label: t(TAB_LABEL[id]),
            current: id === tab,
            extraKey: mark ?? '',
            extra: tabMark(mark, id),
          };
        })}
      />

      <div ref={panelRef} role="region" aria-label={t(TAB_LABEL[tab])} className="space-y-6" data-testid="mobile-apps-panel" data-tab={tab}>
        {/* Apple */}
        {tab === 'apple' && (
          <HelpCard help="mobile-apps.apple" id={settingAnchorId('mobile-apps-apple')} className={`${cardClass} ${SETTING_SECTION_CLASS}`} aria-labelledby={`${ids}-apple`}>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
              <h2 id={`${ids}-apple`} className="text-lg font-semibold text-fg">{t('mobileApps.appleTitle')}</h2>
              {served(!!aasa, 'mobile-apps-aasa-status')}
            </div>
            <fieldset disabled={disabled} className="space-y-5">
              <div data-setting="mobile-apps-apple.teamId" className="max-w-sm">
                <div className={labelRow}>
                  <label htmlFor={`${ids}-team`} className={labelText}>{t('mobileApps.teamId')}</label>
                  <HelpTip id="mobile.apple.teamId" />
                </div>
                <input
                  id={`${ids}-team`}
                  data-help="mobile.apple.teamId"
                  className={`${fieldClass} w-full font-mono uppercase`}
                  value={draft.teamId}
                  onChange={(e) => set({ teamId: e.target.value })}
                  maxLength={10}
                  autoComplete="off"
                  spellCheck={false}
                  dir="ltr"
                  placeholder="ABCDE12345"
                  aria-describedby={`${ids}-team-hint ${ids}-team-error`}
                  aria-invalid={!!problem('apple.teamId')}
                  data-testid="mobile-apps-team-id"
                />
                <span id={`${ids}-team-hint`} className={hint}>{t('mobileApps.teamIdHint')}</span>
                {problem('apple.teamId') && <span id={`${ids}-team-error`} className={errorText}>{t('mobileApps.teamIdInvalid')}</span>}
              </div>

              <div>
                <p className={label} id={`${ids}-bundles`}>{t('mobileApps.bundleIds')}</p>
                {listHeader('apple', 'mobileApps.bundleIdColumn')}
                <ul data-setting="mobile-apps-apple.bundleIds" className="space-y-2" aria-labelledby={`${ids}-bundles`} data-testid="mobile-apps-bundle-list">
                  {draft.apple.map((app, i) => (
                    <li key={i} className="flex flex-wrap items-start gap-2">
                      <Select
                        className={`${fieldClass} min-w-0 flex-1 sm:flex-none sm:w-40`}
                        value={app.role}
                        aria-label={t('mobileApps.appRole')}
                        data-help="mobile.apple.appRole"
                        onChange={(e) => set({ apple: draft.apple.map((a, j) => (j === i ? { ...a, role: e.target.value as MobileAppRole } : a)) })}
                      >
                        {MOBILE_APP_ROLES.map((r) => (
                          <option key={r} value={r}>{t(ROLE_LABEL[r])}</option>
                        ))}
                      </Select>
                      <div className="min-w-0 basis-full order-last sm:order-none sm:basis-0 sm:flex-1">
                        <input
                          className={`${fieldClass} w-full font-mono`}
                          value={app.bundleId}
                          dir="ltr"
                          spellCheck={false}
                          aria-label={t('mobileApps.bundleIdLabel', { n: i + 1 })}
                          data-help="mobile.apple.bundleId"
                          aria-invalid={!!problem(`apple.apps.${i}.bundleId`)}
                          onChange={(e) => set({ apple: draft.apple.map((a, j) => (j === i ? { ...a, bundleId: e.target.value } : a)) })}
                          data-testid={`mobile-apps-bundle-${i}`}
                        />
                        {problem(`apple.apps.${i}.bundleId`) && <span className={errorText}>{t('mobileApps.bundleIdInvalid', { example: pageBrand().apps.apple?.viewer ?? 'com.example.viewer' })}</span>}
                      </div>
                      <button type="button" className={smallButton} onClick={() => set({ apple: draft.apple.filter((_, j) => j !== i) })} aria-label={t('mobileApps.removeRow', { n: i + 1 })}>
                        {t('mobileApps.remove')}
                      </button>
                    </li>
                  ))}
                </ul>
                {problem('apple.apps') && <span className={errorText}>{t('mobileApps.duplicate')}</span>}
                <button type="button" className={`${smallButton} mt-2`} onClick={() => set({ apple: [...draft.apple, { role: 'viewer', bundleId: '' }] })} data-testid="mobile-apps-add-bundle">
                  {t('mobileApps.addBundle')}
                </button>
              </div>

              <div data-setting="mobile-apps-apple.appClipBundleId" className="max-w-md">
                <div className={labelRow}>
                  <label htmlFor={`${ids}-app-clip`} className={labelText}>{t('mobileApps.appClipBundleId')}</label>
                  <HelpTip id="mobile.apple.appClipBundleId" />
                </div>
                <input
                  id={`${ids}-app-clip`}
                  data-help="mobile.apple.appClipBundleId"
                  className={`${fieldClass} w-full font-mono`}
                  value={draft.appClipBundleId}
                  onChange={(e) => set({ appClipBundleId: e.target.value })}
                  autoComplete="off"
                  spellCheck={false}
                  dir="ltr"
                  placeholder={pageBrand().apps.apple?.viewerClip}
                  aria-describedby={`${ids}-app-clip-hint ${ids}-app-clip-error`}
                  aria-invalid={!!problem('apple.appClipBundleId')}
                  data-testid="mobile-apps-app-clip-bundle"
                />
                <span id={`${ids}-app-clip-hint`} className={hint}>{t('mobileApps.appClipHint')}</span>
                {problem('apple.appClipBundleId') && (
                  <span id={`${ids}-app-clip-error`} className={errorText}>
                    {draft.apple.some((a) => a.bundleId.trim() && a.bundleId.trim() === draft.appClipBundleId.trim())
                      ? t('mobileApps.duplicate')
                      : t('mobileApps.bundleIdInvalid', { example: pageBrand().apps.apple?.viewer ?? 'com.example.viewer' })}
                  </span>
                )}
              </div>

              <div className="rounded border border-border p-4 space-y-3">
                <div data-setting="mobile-apps-apple.appAttest" className="flex items-start gap-1">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input type="checkbox" data-help="mobile.apple.appAttest" className={check} checked={draft.appAttest} onChange={(e) => set({ appAttest: e.target.checked })} aria-describedby={`${ids}-attest-hint`} data-testid="mobile-apps-app-attest" />
                    <span>
                      <span className="block text-fg font-medium">{t('mobileApps.appAttest')}</span>
                      <span id={`${ids}-attest-hint`} className="block text-sm text-fg-muted">{t('mobileApps.appAttestHint')}</span>
                    </span>
                  </label>
                  <HelpTip id="mobile.apple.appAttest" />
                </div>
                {problem('apple.appAttest.enabled') && <span className={errorText}>{t('mobileApps.appAttestNeeds')}</span>}
                <fieldset data-setting="mobile-apps-apple.appAttestEnvironment" className="flex flex-wrap gap-4" disabled={disabled || !draft.appAttest}>
                  {/* The "?" sits in the legend, which a disabled fieldset leaves enabled (read-only admins still read the help) */}
                  <legend className="flex items-center text-sm font-medium text-fg mb-2">
                    {t('mobileApps.appAttestEnvironment')}
                    <HelpTip id="mobile.apple.appAttestEnvironment" />
                  </legend>
                  {(['production', 'development'] as const).map((env) => (
                    <label key={env} className="flex items-center gap-2 text-sm text-fg cursor-pointer">
                      <input type="radio" name="appAttestEnvironment" data-help="mobile.apple.appAttestEnvironment" className={check} checked={draft.appAttestEnvironment === env} onChange={() => set({ appAttestEnvironment: env })} />
                      {t(env === 'production' ? 'mobileApps.envProduction' : 'mobileApps.envDevelopment')}
                    </label>
                  ))}
                </fieldset>
              </div>
            </fieldset>
            <RelatedSettings settingId="mobile-apps-apple" />
          </HelpCard>
        )}

        {/* Android, then the key Play Integrity uses (its own card: it is saved on its own, never by Save) */}
        {tab === 'android' && (
          <>
          <HelpCard help="mobile-apps.android" id={settingAnchorId('mobile-apps-android')} className={`${cardClass} ${SETTING_SECTION_CLASS}`} aria-labelledby={`${ids}-android`}>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
              <h2 id={`${ids}-android`} className="text-lg font-semibold text-fg">{t('mobileApps.androidTitle')}</h2>
              {served(!!links, 'mobile-apps-assetlinks-status')}
            </div>
            <fieldset disabled={disabled} className="space-y-5">
              {listHeader('android', 'mobileApps.packageColumn')}
              <ul data-setting="mobile-apps-android.packages" className="space-y-4" data-testid="mobile-apps-package-list">
                {draft.android.map((app, i) => (
                  <li key={i} className="rounded border border-border p-4">
                    <div className="flex flex-wrap items-start gap-2">
                      <Select
                        className={`${fieldClass} min-w-0 flex-1 sm:flex-none sm:w-40`}
                        value={app.role}
                        aria-label={t('mobileApps.appRole')}
                        data-help="mobile.android.appRole"
                        onChange={(e) => set({ android: draft.android.map((a, j) => (j === i ? { ...a, role: e.target.value as MobileAppRole } : a)) })}
                      >
                        {MOBILE_APP_ROLES.map((r) => (
                          <option key={r} value={r}>{t(ROLE_LABEL[r])}</option>
                        ))}
                      </Select>
                      <input
                        className={`${fieldClass} min-w-0 basis-full order-last sm:order-none sm:basis-0 sm:flex-1 font-mono`}
                        value={app.packageName}
                        dir="ltr"
                        spellCheck={false}
                        aria-label={t('mobileApps.packageLabel', { n: i + 1 })}
                        data-help="mobile.android.packageName"
                        onChange={(e) => set({ android: draft.android.map((a, j) => (j === i ? { ...a, packageName: e.target.value } : a)) })}
                        data-testid={`mobile-apps-package-${i}`}
                      />
                      <button type="button" className={smallButton} onClick={() => set({ android: draft.android.filter((_, j) => j !== i) })} aria-label={t('mobileApps.removeRow', { n: i + 1 })}>
                        {t('mobileApps.remove')}
                      </button>
                    </div>
                    <div className={`${labelRow} mt-3`}>
                      <label htmlFor={`${ids}-fp-${i}`} className={labelText}>{t('mobileApps.fingerprints')}</label>
                      <HelpTip id="mobile.android.sha256Fingerprints" context={t('mobileApps.packageLabel', { n: i + 1 })} />
                    </div>
                    <textarea data-setting="mobile-apps-android.fingerprints"
                      id={`${ids}-fp-${i}`}
                      data-help="mobile.android.sha256Fingerprints"
                      className={`${fieldClass} w-full font-mono text-xs ${growClass}`}
                      rows={growRows(app.fingerprints)}
                      dir="ltr"
                      spellCheck={false}
                      value={app.fingerprints}
                      placeholder="AA:BB:CC:…"
                      aria-describedby={`${ids}-fp-hint`}
                      aria-invalid={!!androidProblem(i)}
                      onChange={(e) => set({ android: draft.android.map((a, j) => (j === i ? { ...a, fingerprints: e.target.value } : a)) })}
                      data-testid={`mobile-apps-fingerprints-${i}`}
                    />
                    {androidProblem(i) && <span className={errorText}>{t(androidProblem(i) === CI_ANDROID_CERT_PROBLEM ? 'mobileApps.ciFingerprint' : 'mobileApps.packageInvalid')}</span>}
                  </li>
                ))}
              </ul>
              <span id={`${ids}-fp-hint`} className={hint}>{t('mobileApps.fingerprintsHint')}</span>
              {problem('android.apps') && <span className={errorText}>{t('mobileApps.duplicate')}</span>}
              <button type="button" className={smallButton} onClick={() => set({ android: [...draft.android, { role: 'viewer', packageName: '', fingerprints: '' }] })} data-testid="mobile-apps-add-package">
                {t('mobileApps.addPackage')}
              </button>

              <div className="rounded border border-border p-4 space-y-3">
                <div data-setting="mobile-apps-android.playIntegrity" className="flex items-start gap-1">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input type="checkbox" data-help="mobile.android.playIntegrity" className={check} checked={draft.playIntegrity} onChange={(e) => set({ playIntegrity: e.target.checked })} aria-describedby={`${ids}-pi-hint`} data-testid="mobile-apps-play-integrity" />
                    <span>
                      <span className="block text-fg font-medium">{t('mobileApps.playIntegrity')}</span>
                      <span id={`${ids}-pi-hint`} className="block text-sm text-fg-muted">{t('mobileApps.playIntegrityHint')}</span>
                    </span>
                  </label>
                  <HelpTip id="mobile.android.playIntegrity" />
                </div>
                <div data-setting="mobile-apps-android.cloudProject" className="max-w-sm">
                  <div className={labelRow}>
                    <label htmlFor={`${ids}-project`} className={labelText}>{t('mobileApps.cloudProject')}</label>
                    <HelpTip id="mobile.android.cloudProjectNumber" />
                  </div>
                  <input
                    id={`${ids}-project`}
                    data-help="mobile.android.cloudProjectNumber"
                    className={`${fieldClass} w-full font-mono`}
                    inputMode="numeric"
                    dir="ltr"
                    value={draft.cloudProjectNumber}
                    onChange={(e) => set({ cloudProjectNumber: e.target.value })}
                    aria-invalid={!!problem('android.playIntegrity.cloudProjectNumber')}
                    data-testid="mobile-apps-cloud-project"
                  />
                  {problem('android.playIntegrity.cloudProjectNumber') && <span className={errorText}>{t('mobileApps.cloudProjectInvalid')}</span>}
                  {problem('android.playIntegrity.enabled') && <span className={errorText}>{t('mobileApps.playIntegrityNeeds')}</span>}
                  {problem(PLAY_INTEGRITY_KEY_PROBLEM_PATH) && (
                    <span className={errorText} data-testid="mobile-apps-play-integrity-needs-key">
                      {fillNodes(t('mobileApps.playIntegrityNeedsKey'), {
                        link: (
                          <a href={`#${PLAY_INTEGRITY_KEY_ANCHOR}`} className={`${linkClass} underline`}>
                            {t('mobileApps.playIntegrityKey.title')}
                          </a>
                        ),
                      })}
                    </span>
                  )}
                </div>
              </div>
            </fieldset>
            <RelatedSettings settingId="mobile-apps-android" />
          </HelpCard>
          <PlayIntegrityKeyPanel view={state.playIntegrityKey} canManage={canManageKey} keyProblem={!!problem(PLAY_INTEGRITY_KEY_PROBLEM_PATH)} />
          </>
        )}

        {/* Requiring a proof */}
        {tab === 'attestation' && (
          <HelpCard help="mobile-apps.enforce" id={settingAnchorId('mobile-apps-enforce')} className={`${cardClass} ${SETTING_SECTION_CLASS}`} aria-labelledby={`${ids}-enforce`}>
            <h2 id={`${ids}-enforce`} className="text-lg font-semibold text-fg mb-2">{t('mobileApps.enforceTitle')}</h2>
            <p className="text-sm text-fg-muted mb-3">{t('mobileApps.enforceHint')}</p>
            <fieldset data-setting="mobile-apps-enforce.enforceClients" disabled={disabled}>
              <div className={labelRow}>
                <label htmlFor={`${ids}-clients`} className={labelText}>{t('mobileApps.enforceClients')}</label>
                <HelpTip id="mobile.attestation.enforceClientIds" />
              </div>
              <textarea
                id={`${ids}-clients`}
                data-help="mobile.attestation.enforceClientIds"
                className={`${fieldClass} w-full font-mono text-xs ${growClass}`}
                rows={growRows(draft.enforceClientIds)}
                dir="ltr"
                spellCheck={false}
                value={draft.enforceClientIds}
                onChange={(e) => set({ enforceClientIds: e.target.value })}
                data-testid="mobile-apps-enforce-clients"
              />
            </fieldset>
            <p className="text-sm text-fg mt-3" data-testid="mobile-apps-attestation-summary">
              {t('mobileApps.attestationSummary', {
                apple: attestation.apple.enabled ? t('mobileApps.on') : t('mobileApps.off'),
                android: attestation.android.enabled ? t('mobileApps.on') : t('mobileApps.off'),
              })}
            </p>
            <RelatedSettings settingId="mobile-apps-enforce" />
          </HelpCard>
        )}

        {/* What the site serves, on both domains */}
        {tab === 'files' && (
          <>
            <HelpCard help="mobile-apps.files" className={cardClass} aria-labelledby={`${ids}-files`}>
              <h2 id={`${ids}-files`} className="text-lg font-semibold text-fg mb-2">{t('mobileApps.filesTitle')}</h2>
              <p className="text-sm text-fg-muted mb-4">{t('mobileApps.filesHint')}</p>
              <div className="grid gap-4 lg:grid-cols-2">
                {[
                  { name: 'apple-app-site-association', doc: aasa, testId: 'mobile-apps-preview-aasa', statusTestId: 'mobile-apps-files-aasa-status' },
                  { name: 'assetlinks.json', doc: links, testId: 'mobile-apps-preview-assetlinks', statusTestId: 'mobile-apps-files-assetlinks-status' },
                ].map((file) => fileBlock(siteUrl, file))}
              </div>
            </HelpCard>

            {/* What the short-link domain serves (alummahnow.link) */}
            <HelpCard help="mobile-apps.short-links" className={cardClass} aria-labelledby={`${ids}-short-files`} data-testid="mobile-apps-short-links-files">
              <h2 id={`${ids}-short-files`} className="text-lg font-semibold text-fg mb-2">{t('mobileApps.shortLinksFilesTitle')}</h2>
              <p className="text-sm text-fg-muted mb-4">{t('mobileApps.shortLinksFilesHint')}</p>
              <div className="grid gap-4 lg:grid-cols-2">
                {[
                  { name: 'apple-app-site-association', doc: shortAasa, testId: 'mobile-apps-preview-short-aasa', statusTestId: 'mobile-apps-short-aasa-status' },
                  { name: 'assetlinks.json', doc: shortLinks, testId: 'mobile-apps-preview-short-assetlinks', statusTestId: 'mobile-apps-short-assetlinks-status' },
                ].map((file) => fileBlock(shortLinkUrl, file))}
              </div>
            </HelpCard>

          </>
        )}

        {tab === 'history' && (
          <HelpCard help="mobile-apps.history" className={cardClass} aria-labelledby={`${ids}-history`}>
            <h2 id={`${ids}-history`} className="text-lg font-semibold text-fg mb-2">{t('mobileApps.historyTitle')}</h2>
            {history.length === 0 ? (
              <p className="text-sm text-fg-muted">{t('mobileApps.historyEmpty')}</p>
            ) : (
              <ul className="space-y-1 text-sm text-fg-muted" data-testid="mobile-apps-history">
                {history.map((h) => (
                  <li key={h.id}>{fillNodes(t('mobileApps.historyEntry', { summary: changeSummary(h, t, locale) }), { date: <LocalTime value={h.createdAt} withTime />, actor: <UserName id={h.actorId} showEmail={false} /> })}</li>
                ))}
              </ul>
            )}
          </HelpCard>
        )}
      </div>

      <div className="space-y-3">
        <p className="text-sm text-fg-muted" data-testid="mobile-apps-last-changed">
          {state.updatedAt
            ? fillNodes(t('mobileApps.lastChanged'), { date: <LocalTime value={state.updatedAt} withTime />, actor: state.updatedBy ? <UserName id={state.updatedBy} showEmail={false} /> : '—' })
            : t('mobileApps.neverChanged')}
        </p>
        {error && <ErrorAlert testId="mobile-apps-save-error">{error}</ErrorAlert>}
        <p role="status" className="text-sm text-fg" data-testid="mobile-apps-saved">{notice}</p>
        {canEdit ? (
          <PageSave row>
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={busy || !dirty}
              onClick={() => {
                setDraft(toDraft(state.settings));
                setShowProblems(false);
                setError(null);
              }}
            >
              {t('mobileApps.discard')}
            </button>
            <button type="submit" className={primaryButtonClass} disabled={busy || !dirty} data-testid="mobile-apps-save">
              {busy ? t('mobileApps.saving') : t('mobileApps.save')}
            </button>
          </PageSave>
        ) : (
          <p className="text-sm text-fg-muted" data-testid="mobile-apps-read-only">{t('mobileApps.readOnly')}</p>
        )}
      </div>
    </form>
  );
}

/** What a change touched, in words: "Team ID, Android fingerprints". */
function changeSummary(h: MobileAppsChange, t: (key: MessageKey) => string, locale: string): string {
  const before = h.oldValue;
  const after = h.newValue;
  const parts: string[] = [];
  if (!before || before.apple.teamId !== after.apple.teamId) parts.push(t('mobileApps.teamId'));
  if (!before || JSON.stringify(before.apple.apps) !== JSON.stringify(after.apple.apps)) parts.push(t('mobileApps.bundleIds'));
  if (!before || (before.apple.appClipBundleId ?? '') !== (after.apple.appClipBundleId ?? '')) parts.push(t('mobileApps.appClipBundleId'));
  if (!before || JSON.stringify(before.android.apps) !== JSON.stringify(after.android.apps)) parts.push(t('mobileApps.androidTitle'));
  if (!before || JSON.stringify(before.apple.appAttest) !== JSON.stringify(after.apple.appAttest)) parts.push(t('mobileApps.appAttest'));
  if (!before || JSON.stringify(before.android.playIntegrity) !== JSON.stringify(after.android.playIntegrity)) parts.push(t('mobileApps.playIntegrity'));
  if (!before || JSON.stringify(before.attestation) !== JSON.stringify(after.attestation)) parts.push(t('mobileApps.enforceTitle'));
  return parts.join(locale === 'ar' ? '، ' : ', ');
}
