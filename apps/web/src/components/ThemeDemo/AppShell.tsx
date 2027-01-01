'use client';
// The application shell: the shared header (docs/design/NAV.md "Header"), the side rail / drawer and the
// phone tab bar. One component for both directions.
import { useChannelForcedMode } from '@/lib/channel-design/use-channel-mode';
import { HeaderSearch, openHeaderSearch } from '@/components/Header/HeaderSearch';
import { Fragment, useEffect, useState, type MouseEvent } from 'react';
import Link, { useLinkStatus } from '@/components/common/AppLink';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useTheme } from 'next-themes';
import { CalendarDays, ChevronLeft, ChevronRight, CircleUserRound, Clock, Compass, Download, Heart, History, Home, Menu, ShieldCheck, Tv, BookOpen, BookOpenText, Mail, Activity, Info, MoonStar, X, type LucideIcon } from 'lucide-react';
import { CircleHelp } from '@/components/ui/lucide-legacy-icons';
import { useLanguage } from '@/hooks/useLanguage';
import { saveLanguagePreference } from '@/lib/i18n/utils';
import { NotificationBell } from '@/components/notifications/NotificationBell';
import { UnifiedNavigation } from '@/components/UnifiedNavigation';
import { ShortsIcon } from '@/components/shorts/ShortsIcon';
import { setOpenedFromBar } from '@/lib/shorts/from-bar';
import { UploadAction } from '@/components/Header/UploadAction';
import { HeaderBrand, HeaderEnvBadge, HeaderLangButton, HeaderMenuButton, HeaderModeButton, HeaderMoreRows, langSwitchHref } from '@/components/Header/HeaderParts';
import { useBellOut } from '@/components/Header/useBellOut';
import { HEADER_LABELS } from '../../../../../packages/fanous-tokens/nav/header.js';
import { brandLogo } from '@/components/brand/BrandLogo';
import { useOptionalAuth } from '@/components/AuthProvider/authContext';
import { SubscriptionRail } from './SubscriptionRail';
import { useRailMotion } from './rail-breakpoint';
import { useMoreBelow } from './rail-scroll';
import { statusPageUrl } from '@/lib/navigation/destinations';
import { getEnvironment } from '@/lib/runtime-config';
import { IdentityTour } from '@/components/help/IdentityTour';
import { useFeatures } from '@/hooks/useFeatures';
import { useIslamic } from '@/lib/islamic/useIslamic';
import { islamicTranslations } from '@/lib/brand';
import { isStudioVideoEditPath } from '@/lib/studio/links';
import { CREDITS_COPY } from '@/lib/credits/copy';
import { APPS_COPY } from '@/lib/apps/copy';
import { pageStoreListings } from '@/lib/apps/stores';

const L = {
  en: { about: 'About', status: 'Status', browse: 'Browse', more: 'More', events: 'Events', history: 'History', watchLater: 'Watch later', liked: 'Liked videos', close: 'Close menu' },
  ar: { about: 'من نحن', status: 'حالة الخدمات', browse: 'تصفّح', more: 'المزيد', events: 'الفعاليات', history: 'السجل', watchLater: 'المشاهدة لاحقًا', liked: 'المرئيات التي أعجبتك', close: 'إغلاق القائمة' },
};

/** `hub`: the "You" entry. In the collapsed rail it is an icon item; in the open rail and the drawer it reads as
 * the section's heading link ("You ›") over History, Watch later and Liked videos (owner, 2026-11-13). */
interface Item {
  label: string;
  href: string;
  icon: LucideIcon;
  tab?: boolean;
  /** In the tab bar only from 640px: on a phone it is in More, the first entry */
  tabWide?: boolean;
  /** A link that answers with another page at each press: never read ahead */
  fresh?: boolean;
  hub?: boolean;
  /** Extra section paths highlighted under this phone bottom-nav tab (e.g. History under You). */
  tabPaths?: string[];
  external?: boolean;
  testId?: string;
}

export function matchNavPath(pathname: string, base: string, href: string): boolean {
  const clean = href.replace(/\/$/, '');
  return clean === base ? pathname === base || pathname === `${base}/` : pathname === clean || pathname.startsWith(`${clean}/`);
}

export function currentTabHref(
  pathname: string,
  base: string,
  tabs: ReadonlyArray<{ href: string; tabPaths?: readonly string[] }>,
): string | undefined {
  let best: { href: string; len: number } | undefined;
  for (const tab of tabs) {
    for (const candidate of [tab.href, ...(tab.tabPaths ?? [])]) {
      if (matchNavPath(pathname, base, candidate) && (!best || candidate.length > best.len)) {
        best = { href: tab.href, len: candidate.length };
      }
    }
  }
  return best?.href;
}

/** In a link: marks it as current from the press on, while the page it leads to is on its way (system.css) */
function Opening() {
  return useLinkStatus().pending ? <i hidden data-opening="" /> : null;
}

export function AppShell() {
  const { t, lang, oppositeLanguage } = useLanguage();
  const pathname = usePathname() ?? '';
  const focusedVideoEdit = isStudioVideoEditPath(pathname);
  const router = useRouter();
  const params = useSearchParams();
  const { resolvedTheme, setTheme } = useTheme();
  // A channel shown in one mode only: the header's control says so (wiki AUN-CHANNEL-DESIGN §6)
  const channelMode = useChannelForcedMode();
  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const [bellSlot, setBellSlot] = useState<HTMLElement | null>(null);
  const [bellNew, setBellNew] = useState<string | null>(null);
  const bellOut = useBellOut();
  const { user } = useOptionalAuth();
  // Credits (Quran Foundation's attribution and editions) only while Quran text from QF is shown here
  const { features } = useFeatures();
  const showCredits = features.quranText || features.quranEditions;
  const showApps = features.appDownloads || pageStoreListings().length > 0;
  // Signed in, it is in Settings; signed out, this is the way to it (the choices then live on the device)
  const islamic = useIslamic();
  const showIslamic = islamic.available && islamic.signedIn === false;
  const c = lang === 'ar' ? L.ar : L.en;
  const base = `/${lang}`;
  const rtl = lang === 'ar';

  // One build serves stage and production: the env's status host is known only in the browser
  const [statusHref, setStatusHref] = useState(() => statusPageUrl('', lang));
  useEffect(() => { setMounted(true); setStatusHref(statusPageUrl(window.location.hostname, lang)); }, [lang]);
  useRailMotion(open);
  // The rail's list: data-more-below while items are below; the edge strip under it shades then (#1620)
  const railList = useMoreBelow<HTMLDivElement>();
  // A new page closes the menu. Not in an effect: that one also ran on the first page, after a quick press had opened it
  const [openPath, setOpenPath] = useState(pathname);
  if (openPath !== pathname) {
    setOpenPath(pathname);
    setOpen(false);
  }
  // Anywhere but on a Short, the next one opened has a Back again
  const onShort = /^\/[^/]+\/shorts\/[^/]+/.test(pathname ?? '');
  useEffect(() => { if (!onShort) setOpenedFromBar(false); }, [onShort]);
  useEffect(() => { document.documentElement.dataset.rail = open ? 'open' : 'closed'; }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  const groups: { title?: string; items: Item[] }[] = [
    { items: [
      { label: t.navigation.homeLink, href: `${base}/`, icon: Home, tab: true },
      // The player at the newest Short, at each press (app/[locale]/shorts/newest)
      { label: t.rails.shorts, href: `${base}/shorts/newest`, icon: ShortsIcon, tab: true, tabPaths: [`${base}/shorts`], fresh: true, testId: 'nav-shorts' },
      { label: t.navigation.explore, href: `${base}/explore`, icon: Compass, tab: true, tabWide: true },
      { label: t.navigation.subscriptions, href: `${base}/subscriptions`, icon: Tv, tab: true },
      ...(features.eventCalendar ? [{ label: c.events, href: `${base}/events`, icon: CalendarDays, testId: 'nav-events' }] : []),
    ] },
    { items: [
      { label: t.navigation.library, href: `${base}/library`, icon: CircleUserRound, tab: true, hub: true, tabPaths: [`${base}/history`] },
      { label: c.history, href: `${base}/history`, icon: History },
      { label: c.watchLater, href: `${base}/library/watch-later`, icon: Clock },
      { label: c.liked, href: `${base}/library/liked`, icon: Heart },
    ] },
    { title: c.more, items: [
      // The CMS About page (the one www serves), app/[locale]/about
      { label: c.about, href: `${base}/about`, icon: Info },
      { label: t.help.navLabel, href: `${base}/help`, icon: CircleHelp },
      ...(showIslamic ? [{ label: islamicTranslations(rtl ? 'ar' : 'en').settings.title, href: `${base}/settings/islamic`, icon: MoonStar, testId: 'nav-islamic' }] : []),
      { label: t.navigation.privacyAndCookies, href: `${base}/settings/privacy`, icon: ShieldCheck },
      { label: t.communityGuidelines.navLabel, href: `${base}/community-guidelines`, icon: BookOpen },
      ...(showCredits ? [{ label: CREDITS_COPY[rtl ? 'ar' : 'en'].navLabel, href: `${base}/credits`, icon: BookOpenText, testId: 'nav-credits' }] : []),
      ...(showApps ? [{ label: APPS_COPY[rtl ? 'ar' : 'en'].navLabel, href: `${base}/apps`, icon: Download, testId: 'nav-apps' }] : []),
      { label: t.contact.navLabel, href: `${base}/contact`, icon: Mail },
      // The public status page (apps/status): its own host, so it opens even when this site is down
      { label: c.status, href: statusHref, icon: Activity, external: true, testId: 'nav-status' },
    ] },
  ];

  // The same page and query in the other language (the locale prefix swapped)
  const langHref = langSwitchHref(pathname, lang, params?.toString());
  const switchLanguage = (e: MouseEvent<HTMLAnchorElement>) => {
    // A modified click (new tab or window) follows the link itself
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    saveLanguagePreference(oppositeLanguage);
    router.push(langHref);
  };

  const dark = mounted && resolvedTheme === 'dark';
  const toggleMode = () => setTheme(dark ? 'light' : 'dark');
  const environment = getEnvironment();
  // The controls that leave the bar with larger text on a phone (docs/design/NAV.md "Larger text"), first in the drawer
  const more = (
    <div className="nv-group aun-more-menu" data-testid="header-more">
      <HeaderMoreRows lang={lang} dark={dark} locked={channelMode} href={langHref} onLanguage={switchLanguage} onMode={toggleMode} onSearch={() => { setOpen(false); openHeaderSearch(); }} />
      {/* With the tab bar on the page the bar has no menu button, and the bell always fits */}
      {focusedVideoEdit && <div ref={setBellSlot} className="contents" />}
    </div>
  );
  const tabs = groups.flatMap((g) => g.items).filter((i) => i.tab);
  // One current item per list: when a parent and its sub-page are both listed ("You" and Watch later), only the
  // most specific match is the current page. The rail lists History itself, so it is not under "You" there
  const currentRail = currentTabHref(pathname, base, groups.flatMap((g) => g.items).filter((i) => !i.external).map((i) => (i.hub ? { href: i.href } : i)));
  const currentTab = currentTabHref(pathname, base, tabs);
  // Pressed on a Short it leads to the newest in its place, as every move in the player does: no Back to the same Short
  const freshLink = {
    prefetch: false,
    replace: pathname.startsWith(`${base}/shorts/`),
    onClick: (e: MouseEvent<HTMLAnchorElement>) => {
      if (!(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0)) setOpenedFromBar(true);
    },
  };
  const tab = (it: Item) => (
    <Link key={it.href} href={it.href} {...(it.fresh && freshLink)} className={it.tabWide ? 'tb tb-wide' : 'tb'} aria-current={it.href === currentTab ? 'page' : undefined}><it.icon aria-hidden="true" /><span>{it.label}</span>{it.fresh && <Opening />}</Link>
  );

  return (
    // display: contents: this wrapper only carries the direction. As a box it was exactly the header's
    // height, and a sticky header can't outlast its parent: it scrolled away with the page, leaving the
    // rail's top band empty (owner, 2026-11-16: "why is nav floating"). The header, rail (.nv-panel) and
    // tab bar (.tabbar) must never sit inside a box that clips, transforms or filters them.
    <div dir={rtl ? 'rtl' : 'ltr'} className="contents">
      {/* The shared header (docs/design/NAV.md "Header"; pieces in Header/HeaderParts.tsx, checked against
          packages/fanous-tokens/nav/header.js): drawer toggle, brand, env badge, search, then Upload, the
          bell, language, light/dark and the account (or Sign in); mirrored in RTL */}
      <header data-keep-clicks="" className="ah aun-header aun-header-more" data-focused-video-edit={focusedVideoEdit || undefined}>
        {/* The video editor has no tab bar and no drawer: its menu button is there only while larger text has taken
            something out of the bar, and its menu holds only that. It carries the bell's unread dot while the bell is in it */}
        <HeaderMenuButton lang={lang} label={open ? c.close : undefined} unread={focusedVideoEdit && bellOut ? bellNew : null} className={focusedVideoEdit ? 'aun-more-menu' : 'ah-menu'} aria-expanded={open} data-testid="nav-drawer-toggle" onClick={() => setOpen(!open)} />
        <HeaderBrand lang={lang} href={`${base}/`} app={t.navigation.appVideos} link={Link} img={{ srcSet: brandLogo().srcSet, loading: 'eager', fetchPriority: 'high', decoding: 'async', 'data-testid': 'brand-logo' }} />
        <HeaderEnvBadge environment={environment} lang={lang} />
        <div className="aun-header-primary ah-primary"><HeaderSearch /></div>
        <div className="aun-header-tools ah-end">
          {!focusedVideoEdit && <UploadAction />}
          <NotificationBell dir={rtl ? 'rtl' : 'ltr'} moreSlot={bellSlot} onNew={setBellNew} />
          <HeaderLangButton lang={lang} href={langHref} onClick={switchLanguage} />
          <HeaderModeButton lang={lang} dark={dark} locked={channelMode} onClick={toggleMode} />
          <UnifiedNavigation />
        </div>
      </header>

      {open && <button type="button" className={focusedVideoEdit ? 'nv-scrim aun-more-menu' : 'nv-scrim'} aria-label={c.close} tabIndex={-1} onClick={() => setOpen(false)} />}
      {focusedVideoEdit && <nav className="nv-panel aun-more-menu" data-open={open} data-testid="header-more-nav" aria-label={HEADER_LABELS[rtl ? 'ar' : 'en'].menu}>
        <div className="nv-scroll">{more}</div>
        <div className="nv-foot">
          <button type="button" className="ic ic-sm nv-close" aria-label={c.close} onClick={() => setOpen(false)}><X aria-hidden="true" /></button>
        </div>
      </nav>}
      {!focusedVideoEdit && <nav className="nv-panel" data-open={open} data-testid="side-nav" aria-label={c.browse}>
        <div className="nv-scroll" ref={railList} data-testid="side-nav-list">
          {more}
          {groups.map((g, i) => (
            <Fragment key={g.title ?? i}>
            {/* The subscribed channels, between "You" and "More" */}
            {g.title && <SubscriptionRail userId={user?.id ?? null} open={open} pathname={pathname} />}
            <div className="nv-group">
              {g.title && <div className="nv-heading">{g.title}</div>}
              {g.items.map((it) => it.external ? (
                <a key={it.label} href={it.href} className="nv" data-testid={it.testId} title={it.label}>
                  <it.icon aria-hidden="true" /><span>{it.label}</span>
                </a>
              ) : (
                <Link key={it.href} href={it.href} {...(it.fresh && freshLink)} className={it.hub ? 'nv nv-hub' : it.tab && !it.tabWide ? 'nv nv-in-bar' : 'nv'} data-testid={it.hub ? 'nav-you' : it.testId} aria-current={it.href === currentRail ? 'page' : undefined} title={it.label}>
                  <it.icon aria-hidden="true" /><span>{it.label}</span>
                  {it.fresh && <Opening />}
                  {it.hub && (rtl ? <ChevronLeft className="nv-chev" aria-hidden="true" /> : <ChevronRight className="nv-chev" aria-hidden="true" />)}
                </Link>
              ))}
            </div>
            </Fragment>
          ))}
        </div>
        {/* The scroll hint (#1620): a 14px strip below the list, outside its scroll box, so it never sits
            over an item; with a line, a soft shadow and a small down chevron only while the list says more items are below (system.css .nv-edge) */}
        <div className="nv-edge" aria-hidden="true" />
        {/* Language and light/dark live in the header (docs/design/NAV.md); the drawer keeps its close button */}
        <div className="nv-foot">
          <button type="button" className="ic ic-sm nv-close" aria-label={c.close} onClick={() => setOpen(false)}><X aria-hidden="true" /></button>
        </div>
      </nav>}

      {/* The identity tour: offered once per account, re-opened from Help */}
      <IdentityTour />

      {/* Phone tab bar: Home, Shorts, Subscriptions, You and More; Explore is the first entry in More, which is then the
          current one (wiki AUN-FEED-RANKING §10.3). From 640px it has Explore itself. Below 640px it also carries Upload (centre) and More (the drawer), which leave the header
          there so that language, light/dark and the account fit beside the logo (docs/design/NAV.md "Phone") */}
      {!focusedVideoEdit && <nav className="tabbar" data-keep-clicks="" aria-label={c.browse}>
        {tabs.slice(0, 2).map(tab)}
        <UploadAction variant="tab" />
        {tabs.slice(2).map(tab)}
        <button type="button" className="tb tb-phone" aria-expanded={open} aria-current={tabs.some((i) => i.tabWide && i.href === currentTab) ? 'page' : undefined} data-testid="nav-more-tab" onClick={() => setOpen(!open)}><Menu aria-hidden="true" /><span>{c.more}</span></button>
      </nav>}
    </div>
  );
}
