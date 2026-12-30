'use client';

import Link from '@/components/AppLink';
import { usePathname } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLanguage } from '@/i18n/I18nProvider';
import { PreferencesControls, PreferencesRows } from '@/components/PreferencesControls';
import { AccountMenu } from '@/components/AccountMenu';
import { AdminNotifications } from './AdminNotifications';
import { Icon } from './icons';
import { ControlTip } from '@/components/help/Tip';
import { CommandPalette } from './CommandPalette';
import { useLiveContactBadge } from './useLiveContactBadge';
import {
  activeItem,
  badgeText,
  breadcrumbs,
  groupedItems,
  visibleItems,
  type NavAccess,
  type NavBadges,
  type NavItem,
  NAV_COOKIE,
} from './nav-model';
import { REVIEW_ONLY_HOME } from '@/lib/roles';
import { HeaderBrand, HeaderEnvBadge, HeaderMenuButton } from './HeaderParts';
import { useBellOut } from './useBellOut';
import { NavAccessContext } from './nav-access';
import { SettingAnchorFocus } from '@/components/settings/SettingAnchorFocus';
import { HelpButton, HelpHeaderButton, HelpPanel, toggleHelpForPage } from '@/components/help/HelpPanel';
import { ReturnTrail } from '@/components/shell/ReturnTrail';
import { useReturnTo } from '@/hooks/useReturnTo';

interface AdminShellProps {
  userEmail?: string;
  /** The signed-in account's name by the platform rule (display name, else first + last). */
  userName?: string;
  /** The signed-in account's roles (the account menu's app links). */
  userRoles?: readonly string[];
  /** Auth server origin, for the account menu (its "Al Ummah Now apps" links the other sites) */
  authIssuer?: string;
  /** NEXTJS_ENV: the header's QA / STAGE badge */
  environment?: string;
  access: NavAccess;
  badges: NavBadges;
  /** From the admin_nav cookie, so the first paint has the right width */
  initialRail: boolean;
  children: React.ReactNode;
}

const focusRing = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-focus';

/**
 * The admin's frame. Wide screens: a sidebar of grouped sections (collapsible to an icon rail)
 * beside a top bar with breadcrumbs, search (⌘K) and the account. Tablets: the rail. Phones: the
 * top bar, a bottom bar, and the sidebar as a drawer.
 */
export function AdminShell({ userEmail, userName, userRoles, authIssuer, environment, access, badges, initialRail, children }: AdminShellProps) {
  const { t, locale } = useLanguage();
  const pathname = usePathname();
  const returnTo = useReturnTo();
  const [rail, setRail] = useState(initialRail);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [bellUnread, setBellUnread] = useState<string | null>(null);
  // Larger text has the bell in the menu: the buttons that open the menu carry its unread dot
  const menuUnread = useBellOut() ? bellUnread : null;
  const background = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  // The unread contact count follows contact events on every page, without refreshing the page
  const contactCount = useLiveContactBadge(badges.contact);
  const liveBadges: NavBadges = { ...badges, contact: contactCount };

  const items = useMemo(() => visibleItems(access), [access]);
  const groups = useMemo(() => groupedItems(access), [access]);
  const current = activeItem(pathname, items);
  const crumbs = breadcrumbs(pathname, items);
  const home = access.reviewOnly ? REVIEW_ONLY_HOME : '/dashboard';

  // A new page closes the phone drawer. Not in an effect: that one also ran on the first page, after a quick press had opened it
  const [drawerPath, setDrawerPath] = useState(pathname);
  if (drawerPath !== pathname) {
    setDrawerPath(pathname);
    setDrawerOpen(false);
  }

  // ⌘K / Ctrl+K anywhere
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (background.current?.inert) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The drawer: focus its first link on open, Escape closes and returns focus to the menu button
  useEffect(() => {
    if (!drawerOpen) return;
    drawerRef.current?.querySelector<HTMLElement>('a[href]')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDrawerOpen(false);
        menuButtonRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  const toggleRail = useCallback(() => {
    setRail((value) => {
      const next = !value;
      const secure = window.location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = `${NAV_COOKIE}=${next ? 'rail' : 'full'}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
      return next;
    });
  }, []);

  // Labels: always in the phone drawer; in the rail they stay for screen readers only
  const railHide = rail ? 'md:sr-only' : '';
  const railGone = rail ? 'md:hidden' : '';

  const moreRow = `flex min-h-10 w-full items-center gap-3 rounded-lg px-3 py-2 max-[19.99rem]:gap-2 max-[19.99rem]:px-2 [overflow-wrap:anywhere] text-start text-sm text-drawer-text hover:bg-surface-hover [&_svg]:size-[18px] [&_svg]:shrink-0 [&_svg]:text-drawer-icon ${focusRing}`;

  const navLink = (item: NavItem) => {
    const active = item === current;
    const count = item.badge ? liveBadges[item.badge] : null;
    const text = badgeText(count, locale);
    return (
      <li key={item.href}>
        <ControlTip label={t(item.label)} on={rail}>
        {(tip) => (
        <Link
          {...tip}
          href={item.to ?? item.href}
          aria-current={active ? 'page' : undefined}
          className={`relative flex min-h-10 items-center gap-3 rounded-lg px-3 py-2 text-sm ${focusRing} ${
            active ? 'shell-item-active font-semibold text-drawer-active-text' : 'text-drawer-text hover:bg-surface-hover'
          } ${rail ? 'md:justify-center md:px-0' : ''}`}
        >
          <Icon name={item.icon} className={`size-[18px] ${active ? 'text-drawer-active-text' : 'text-drawer-icon'}`} />
          <span className={`min-w-0 flex-1 truncate ${railHide}`}>{t(item.label)}</span>
          {text && item.badgeTestId && (
            <span
              data-help-exempt="a count inside the nav link it counts; its label says what it counts"
              data-testid={item.badgeTestId}
              data-count={count ?? 0}
              className={`inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-accent px-1.5 text-xs font-semibold text-on-accent ${railGone}`}
            >
              <span aria-hidden="true">{text}</span>
              {item.badgeLabel && <span className="sr-only">{t(item.badgeLabel, { count: count ?? 0 })}</span>}
            </span>
          )}
          {text && (
            <span
              aria-hidden="true"
              className={`absolute end-2 top-1.5 hidden size-2 rounded-full bg-accent ${rail ? 'md:block' : ''}`}
            />
          )}
        </Link>
        )}
        </ControlTip>
      </li>
    );
  };

  const shell = (
    <div ref={background} className="min-h-screen" data-rail={rail}>
      <ReturnTrail />
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:start-2 focus:z-[70] rounded bg-accent px-4 py-2 text-on-accent"
      >
        {t('common.skipToContent')}
      </a>

      {/* The shared header (docs/design/NAV.md "Header"; pieces in shell/HeaderParts.tsx, checked against
          packages/fanous-tokens/nav/header.js), full width over the sidebar and the page as on videos: drawer
          toggle, brand, env badge, breadcrumbs and the ⌘K search, then language, light/dark
          and the account; mirrored in RTL */}
      <header data-keep-clicks="" className="shell-header aun-header aun-header-more text-nav-text">
        <HeaderMenuButton
          ref={menuButtonRef}
          lang={locale}
          onClick={() => setDrawerOpen(true)}
          expanded={drawerOpen}
          controls="admin-nav"
          testId="nav-open"
          unread={menuUnread}
          className="admin-menu-btn"
        />
        <HeaderBrand lang={locale} href={home} app={t('common.admin')} link={Link} />
        <HeaderEnvBadge environment={environment} lang={locale} />
        <div className="aun-header-primary">
          {crumbs.length > 0 && (
            <nav aria-label={t('nav.breadcrumbs')} className="min-w-0 flex-[0_1_auto] max-lg:hidden">
              <ol className="flex min-w-0 items-center gap-1.5 text-sm">
                {crumbs.map((crumb, i) => {
                  const last = i === crumbs.length - 1;
                  return (
                    <li key={crumb.label} className={`flex min-w-0 items-center gap-1.5 ${last ? '' : 'max-md:hidden'}`}>
                      {crumb.href ? (
                        <Link href={returnTo(crumb.href)} className={`truncate rounded text-nav-search-placeholder hover:text-nav-text hover:underline ${focusRing}`}>
                          {t(crumb.label)}
                        </Link>
                      ) : (
                        <span aria-current={last ? 'page' : undefined} className={`truncate ${last ? 'font-semibold text-nav-text' : 'text-nav-search-placeholder'}`}>
                          {t(crumb.label)}
                        </span>
                      )}
                      {/* Points along the reading direction (‹ in Arabic), set here rather than by a CSS flip */}
                      {!last && <span className="inline-flex" style={locale === 'ar' ? { transform: 'scaleX(-1)' } : undefined}><Icon name="chevron" className="size-3.5 text-nav-search-placeholder" /></span>}
                    </li>
                  );
                })}
              </ol>
            </nav>
          )}
          {/* The shared header search (aun-nav.css "header search"): here a launcher for the ⌘K palette, the same
              pill as the videos search box; the icon launcher leaves room for breadcrumbs on narrow desktops */}
          <div className="aun-search-slot lg:flex-[1_1_9rem]">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              data-testid="command-open"
              aria-keyshortcuts="Meta+K Control+K"
              className="aun-search aun-search-launch"
            >
              <span className="aun-search-input">{t('palette.placeholder')}</span>
              <kbd aria-hidden="true" className="aun-search-kbd" dir="ltr">⌘K</kbd>
              <span className="aun-search-submit" aria-hidden="true"><Icon name="search" /></span>
            </button>
          </div>
          <ControlTip label={t('palette.placeholder')}>
            {(tip) => (
              <button
                {...tip}
                type="button"
                onClick={() => setPaletteOpen(true)}
                data-testid="command-open-icon"
                aria-keyshortcuts="Meta+K Control+K"
                aria-label={t('palette.placeholder')}
                className="aun-icon-btn aun-search-open"
              >
                <Icon name="search" />
              </button>
            )}
          </ControlTip>
        </div>
        <div className="aun-header-tools">
          {/* Help for this page (wiki AUN-ADMIN-HELP): between search and the bell; F1 or ⌘/ */}
          <Suspense
            fallback={
              <HelpButton label={t('adminHelp.panel.open')} open={false} />
            }
          >
            <HelpHeaderButton label={t('adminHelp.panel.open')} />
          </Suspense>
          {!access.reviewOnly && <AdminNotifications onUnread={setBellUnread} />}
          <PreferencesControls />
          {/* The account button and menu (docs/design/NAV.md): avatar + name; sign-out lives in the menu */}
          {userEmail && authIssuer && (
            <AccountMenu issuer={authIssuer} currentEmail={userEmail} currentName={userName} roles={userRoles} />
          )}
        </div>
      </header>

      <div className={`md:grid ${rail ? 'md:grid-cols-[76px_minmax(0,1fr)]' : 'md:grid-cols-[264px_minmax(0,1fr)]'}`}>

      {/* Phone drawer scrim */}
      {drawerOpen && (
        <button
          type="button"
          aria-label={t('nav.close')}
          tabIndex={-1}
          onClick={() => setDrawerOpen(false)}
          className="fixed inset-0 z-40 bg-[var(--aun-scrim)] md:hidden"
        />
      )}

      <nav
        ref={drawerRef}
        id="admin-nav"
        aria-label={t('nav.label')}
        data-testid="admin-sidebar"
        className={`shell-rail fixed inset-y-0 start-0 z-50 flex w-[300px] max-w-[86vw] flex-col border-e border-drawer-divider transition-transform duration-200 md:sticky md:top-16 md:z-auto md:h-[calc(100dvh-4rem)] md:w-auto md:max-w-none md:translate-x-0 ${
          drawerOpen ? 'translate-x-0' : 'max-md:invisible max-md:-translate-x-full max-md:rtl:translate-x-full'
        }`}
      >
        {/* The brand is in the header (docs/design/NAV.md "Header"); the phone drawer keeps its close button */}
        <div className="flex items-center justify-end px-3 pt-3 md:hidden">
          <button
            type="button"
            onClick={() => setDrawerOpen(false)}
            aria-label={t('nav.close')}
            className={`grid size-10 place-items-center rounded-lg text-drawer-icon hover:bg-surface-hover ${focusRing}`}
          >
            <Icon name="close" />
          </button>
        </div>

        {/* The list scrolls above the foot, never under it: no fade over the last items (AUDIT-2 2026-11-22: a dimmed item read as disabled) */}
        <div className="flex-1 overflow-y-auto px-2.5 pb-3 md:pt-3">
          {/* Larger text on a phone (docs/design/NAV.md "Larger text"): the controls that left the bar lead the Menu.
              Search is not one of them: on phones it is in the bottom bar at every text size */}
          <div className="aun-more-menu border-b border-drawer-divider pb-2" data-testid="header-more">
            <PreferencesRows className={moreRow} />
            {!access.reviewOnly && (
              <Link href="/notifications" className={`${moreRow} aun-more aun-more-bell`} data-testid="more-notifications">
                <Icon name="bell" className="size-[18px]" />
                <span>{bellUnread ?? t('notifications.title')}</span>
              </Link>
            )}
          </div>
          {/* Phones: the header has no room for the help button, so Help for this page leads the Menu */}
          <div className="border-b border-drawer-divider pb-2 md:hidden">
            <button
              type="button"
              onClick={() => {
                setDrawerOpen(false);
                toggleHelpForPage(menuButtonRef.current);
              }}
              data-testid="help-open-menu"
              className={`flex min-h-10 w-full items-center gap-3 rounded-lg px-3 py-2 text-start text-sm text-drawer-text hover:bg-surface-hover ${focusRing}`}
            >
              <Icon name="help" className="size-[18px] text-drawer-icon" />
              <span className="min-w-0 flex-1 truncate">{t('adminHelp.panel.open')}</span>
            </button>
          </div>
          {groups.map((group) => (
            <div key={group.id} className="border-t border-drawer-divider py-2 first:border-t-0">
              <h2 className={`px-3 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wider text-fg-subtle rtl:text-xs rtl:normal-case rtl:tracking-normal ${railHide}`}>
                {t(group.label)}
              </h2>
              <ul className="flex flex-col gap-0.5">{group.items.map(navLink)}</ul>
            </div>
          ))}
        </div>

        {/* Language and light/dark are in the header (docs/design/NAV.md); the foot keeps the rail toggle */}
        <div className="hidden border-t border-drawer-divider px-3 py-3 md:flex md:flex-col md:gap-2">
          <ControlTip label={rail ? t('nav.expand') : t('nav.collapse')}>
            {(tip) => (
              <button
                {...tip}
                type="button"
                onClick={toggleRail}
                aria-pressed={rail}
                aria-label={rail ? t('nav.expand') : t('nav.collapse')}
                data-testid="nav-collapse"
                className={`hidden size-9 place-items-center rounded-lg text-drawer-icon hover:bg-surface-hover md:grid ${focusRing} ${rail ? 'md:mx-auto' : ''}`}
              >
                <Icon name="sidebar" className="size-[18px] rtl:-scale-x-100" />
              </button>
            )}
          </ControlTip>
        </div>
      </nav>

      <div className="admin-help-push flex min-w-0 flex-col">

        <main id="main-content" tabIndex={-1} className="mx-auto w-full max-w-7xl px-4 pb-24 pt-6 focus:outline-none sm:px-6 md:pb-10 lg:px-8">
          <NavAccessContext.Provider value={access}>
            <Suspense fallback={null}>
              <SettingAnchorFocus />
            </Suspense>
            {children}
          </NavAccessContext.Provider>
        </main>
      </div>
      </div>

      <nav
        aria-label={t('nav.quick')}
        data-aun-bottom-bar
        data-keep-clicks=""
        className="shell-header fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-nav-border pb-[env(safe-area-inset-bottom)] text-nav-text md:hidden"
      >
        {(access.reviewOnly ? [items.find((i) => i.href === REVIEW_ONLY_HOME)] : [items.find((i) => i.href === '/dashboard'), items.find((i) => i.href === '/moderation')]).filter(Boolean).map((item) => {
          const active = item === current;
          return (
            <Link
              key={item!.href}
              href={item!.href}
              aria-current={active ? 'page' : undefined}
              className={`relative flex min-h-14 flex-col items-center justify-center gap-0.5 text-[11px] ${active ? 'font-semibold text-nav-active-text' : 'text-nav-text'} ${focusRing}`}
            >
              <Icon name={item!.icon} className={`size-[22px] ${active ? 'text-nav-active-text' : 'text-nav-icon'}`} />
              {t(item!.label)}
            </Link>
          );
        })}
        <button type="button" onClick={() => setPaletteOpen(true)} className={`flex min-h-14 flex-col items-center justify-center gap-0.5 text-[11px] ${focusRing}`}>
          <Icon name="search" className="size-[22px] text-nav-icon" />
          {t('nav.search')}
        </button>
        <button type="button" onClick={() => setDrawerOpen(true)} aria-controls="admin-nav" aria-expanded={drawerOpen} className={`flex min-h-14 flex-col items-center justify-center gap-0.5 text-[11px] ${focusRing}`}>
          <span className="relative">
            <Icon name="menu" className="size-[22px] text-nav-icon" />
            {menuUnread && <span className="aun-menu-dot" aria-hidden="true" />}
          </span>
          {t('nav.menu')}
          {menuUnread && <span className="sr-only">{locale === 'ar' ? '،' : ','} {menuUnread}</span>}
        </button>
      </nav>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} items={items} access={access} />
    </div>
  );

  return (
    <>
      {shell}
      <Suspense fallback={null}>
        <HelpPanel background={background} />
      </Suspense>
    </>
  );
}
