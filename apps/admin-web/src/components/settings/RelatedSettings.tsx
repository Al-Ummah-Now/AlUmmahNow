'use client';

/**
 * Shared "Related settings" strip for admin settings cards (owner rule, 2026-12-06:
 * "if a setting is related to other settings, it should have links to it").
 *
 * - Resolves bidirectional links from SETTINGS_REGISTRY / SETTINGS_RELATIONS.
 * - Carries filter query params (e.g. Costs ?vendor=...&product=..., Payments ?tab=...)
 *   and redirect-safe ?focus=<anchor>#<anchor> targets.
 * - Renders settings the signed-in admin cannot access as plain text, never a dead link.
 * - Flips directional arrows in RTL (Arabic) and wraps cleanly at 390px without overflow.
 */
import { usePathname } from 'next/navigation';
import Link from '@/components/AppLink';
import { useNavAccess } from '@/components/shell/nav-access';
import type { NavAccess } from '@/components/shell/nav-model';
import { Sep } from '@/components/Sep';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import {
  canAccessSetting,
  getRelatedSettings,
  getRelatedSettingsFor,
  SETTINGS_REGISTRY,
  type ResolvedSettingRelation,
  type SettingId,
  type SettingRelationKind,
} from '@/lib/settings-relations';
import { settingHref } from './anchor';
import { focusSettingAnchor } from './SettingAnchorFocus';

import { Tip } from '@/components/help/Tip';
const KIND_LABEL: Record<SettingRelationKind, MessageKey> = {
  depends_on: 'relatedSettings.kinds.dependsOn',
  affects: 'relatedSettings.kinds.affects',
  shared_budget: 'relatedSettings.kinds.sharedBudget',
  shared_credential: 'relatedSettings.kinds.sharedCredential',
  shared_limit: 'relatedSettings.kinds.sharedLimit',
};

export interface RelatedSettingsProps {
  /** Registered setting id whose bidirectional relations should be shown. */
  settingId?: SettingId;
  /**
   * Other settings shown in the same card: their relations join `settingId`'s in one list, each
   * target once, and links between the card's own settings are left out.
   */
  alsoFor?: readonly SettingId[];
  /** Explicit relations list (for per-entity cards such as a user's tier or caption minutes). */
  items?: readonly ResolvedSettingRelation[];
  /** Override NavAccess (useful in unit tests); defaults to AdminShell's NavAccessContext. */
  access?: NavAccess | null;
  /** Optional extra classes on the outer <nav> container. */
  className?: string;
  /** Tighter presentation for dense rows (e.g. inside a feature row). */
  compact?: boolean;
}

function sameQuery(targetQuery?: Readonly<Record<string, string>>): boolean {
  if (typeof window === 'undefined') return false;
  if (!targetQuery) return true;
  const current = new URLSearchParams(window.location.search);
  return Object.entries(targetQuery).every(([k, v]) => current.get(k) === v);
}

/** Directional arrow pointing along the reading direction (flipped in Arabic RTL). */
function DirectionArrow({ rtl }: { rtl: boolean }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0"
      style={rtl ? { transform: 'scaleX(-1)' } : undefined}
      data-testid="related-setting-arrow"
      data-rtl={rtl ? 'true' : 'false'}
    >
      <svg
        data-help-exempt="the arrow of a labelled link"
        viewBox="0 0 16 16"
        className="size-3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M3.5 8h9" />
        <path d="M8.75 4.25L12.5 8l-3.75 3.75" />
      </svg>
    </span>
  );
}

export function RelatedSettings({
  settingId,
  alsoFor,
  items,
  access: accessProp,
  className,
  compact = false,
}: RelatedSettingsProps) {
  const { t, locale } = useLanguage();
  const contextAccess = useNavAccess();
  const pathname = usePathname();
  const effectiveAccess = accessProp !== undefined ? accessProp : contextAccess;
  const rtl = locale === 'ar';

  const resolved: readonly ResolvedSettingRelation[] =
    items ?? (settingId ? (alsoFor?.length ? getRelatedSettingsFor([settingId, ...alsoFor]) : getRelatedSettings(settingId)) : []);

  if (resolved.length === 0) return null;

  const currentRoute = settingId ? SETTINGS_REGISTRY[settingId].route : pathname;
  const wrapperClass =
    className ?? (compact ? 'mt-3 pt-2.5 border-t border-border/70' : 'mt-5 pt-3 border-t border-border');

  return (
    <nav
      aria-label={t('relatedSettings.heading')}
      className={wrapperClass}
      data-testid={settingId ? `related-settings-${settingId}` : 'related-settings'}
      data-setting-id={settingId ?? ''}
    >
      <p className="text-xs font-medium text-fg-muted">{t('relatedSettings.heading')}</p>
      <ul className="mt-2 flex flex-wrap items-center gap-2">
        {resolved.map(({ target, kind }) => {
          const allowed = canAccessSetting(target, effectiveAccess);
          const href = settingHref(target);
          const kindLabel = t(KIND_LABEL[kind]);
          const settingLabel = t(target.labelKey);
          const isSamePage = target.route === currentRoute && sameQuery(target.query);

          if (!allowed) {
            return (
              <li key={target.id} className="max-w-full">
                <Tip
                  text={t('relatedSettings.noAccessHint')}
                  className="inline-flex max-w-full flex-wrap items-center gap-x-1 rounded-md border border-border bg-surface-2 px-2.5 py-1 text-xs text-fg-muted"
                  data-testid="related-setting-locked"
                  data-target={target.id}
                  data-kind={kind}
                >
                  <span className="break-words font-medium text-fg-muted">{settingLabel}</span>
                  <Sep />
                  <span className="text-fg-subtle">{kindLabel}</span>
                  <span className="sr-only"> ({t('relatedSettings.noAccessHint')})</span>
                </Tip>
              </li>
            );
          }

          return (
            <li key={target.id} className="max-w-full">
              <Link
                href={href}
                onClick={(event) => {
                  if (isSamePage && target.anchor && focusSettingAnchor(target.anchor)) {
                    event.preventDefault();
                    if (typeof window !== 'undefined') {
                      window.history.replaceState(null, '', href);
                    }
                  }
                }}
                className="inline-flex max-w-full flex-wrap items-center gap-x-1.5 rounded-md border border-border bg-surface-2 px-2.5 py-1 text-xs text-link transition-colors hover:border-accent hover:bg-surface-hover hover:text-link-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                data-testid="related-setting-link"
                data-target={target.id}
                data-kind={kind}
              >
                <span className="break-words font-medium">{settingLabel}</span>
                <Sep />
                <span className="text-fg-muted">{kindLabel}</span>
                <DirectionArrow rtl={rtl} />
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
