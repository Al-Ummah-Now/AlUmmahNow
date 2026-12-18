'use client';

/**
 * Help beside the page (wiki AUN-ADMIN-HELP; frames 09–12, 27): the header's help button, F1 or ⌘/ (Ctrl /)
 * open the guide's article for the page underneath, in a panel beside it, so the admin never leaves the
 * page. A labelled side region, not modal: the page moves over and stays usable. In Arabic it opens from
 * the left. On a phone it is a sheet from the bottom, a modal dialog. Esc closes it; focus moves to its
 * title when it opens and back to what opened it when it closes.
 *
 * Its state is the URL (lib/help/panel-url.ts): Back closes it, a link opens it, Learn more in a tooltip
 * opens it at the card's section. Links to other help pages open in the panel; Open the full article
 * goes to /help/<slug>. No feedback buttons and no tours (owner decisions AH-D7, AH-D6).
 */
import { readPanelResult } from '@/lib/help/panel-cache';
import Link from '@/components/AppLink';
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject, type MouseEvent as ReactMouseEvent } from 'react';
import { useLanguage } from '@/i18n/I18nProvider';
import { Icon } from '@/components/shell/icons';
import { helpPanelPage, type HelpPanelResult } from '@/lib/api/help';
import { HELP_PARAM, closeHelp, helpDepth, helpParamValue, openHelp, parseHelpParam, replaceHelp, toggleHelp } from '@/lib/help/panel-url';
import { HelpContent, HelpKindChip, HelpLinkList, HelpReferences, HelpRoles } from './HelpContent';
import { ControlTip } from './Tip';
import { HelpCrumbs } from './HelpCrumbs';
import { helpContentLabels, helpKindLabels } from './labels';

const PREFIX = 'help-panel-';
const iconBtn = 'grid size-9 place-items-center rounded-lg text-fg-muted hover:bg-surface-hover hover:text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-focus';
const PHONE = '(max-width: 767px)';

function usePhone(): boolean {
  const [phone, setPhone] = useState(false);
  useLayoutEffect(() => {
    const q = window.matchMedia(PHONE);
    const on = () => setPhone(q.matches);
    on();
    q.addEventListener('change', on);
    return () => q.removeEventListener('change', on);
  }, []);
  return phone;
}

/** The help param as the panel reads it (also for the header button's aria-expanded). */
export function useHelpOpen(): boolean {
  return useSearchParams().get(HELP_PARAM) !== null;
}

/** Help for this page: the header button, the phone menu item, F1 and ⌘/. Toggles when already open. */
export function toggleHelpForPage(returnFocusTo?: HTMLElement | null) {
  toggleHelp(() => rememberOpener(returnFocusTo));
}

let opener: HTMLElement | null = null;
function rememberOpener(returnFocusTo?: HTMLElement | null) {
  const el = returnFocusTo ?? document.activeElement;
  opener = el instanceof HTMLElement && el !== document.body ? el : null;
}

/** The header's help button (wide screens; on a phone it is the first item of the Menu). */
export function HelpHeaderButton({ label }: { label: string }) {
  const open = useHelpOpen();
  return <HelpButton label={label} open={open} />;
}

export function HelpButton({ label, open }: { label: string; open: boolean }) {
  return (
    <ControlTip label={label}>
      {(tip) => (
        <button
          {...tip}
          type="button"
          onClick={(event) => toggleHelpForPage(event.currentTarget)}
          aria-expanded={open}
          aria-controls={open ? 'admin-help-panel' : undefined}
          aria-keyshortcuts="F1 Meta+/ Control+/"
          aria-label={label}
          data-testid="help-open"
          className="aun-icon-btn admin-help-btn max-md:hidden"
        >
          <Icon name="help" />
        </button>
      )}
    </ControlTip>
  );
}

export function HelpPanel({ background }: { background: RefObject<HTMLDivElement | null> }) {
  const { t, locale } = useLanguage();
  const pathname = usePathname();
  const params = useSearchParams();
  const raw = params.get(HELP_PARAM);
  const [hash, setHash] = useState('');
  const target = parseHelpParam(raw, hash);
  const open = target.mode !== 'closed';
  const phone = usePhone();
  const key = target.mode === 'id' ? `${locale}|id|${target.id}|${target.anchor ?? ''}` : target.mode === 'route' ? `${locale}|route|${pathname}` : null;

  const cache = useRef(new Map<string, HelpPanelResult>());
  const [result, setResult] = useState<{ key: string; value: HelpPanelResult } | null>(null);
  const [depth, setDepth] = useState(0);
  const panelRef = useRef<HTMLElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const wasOpen = useRef(false);

  // A ?help=<id>#<anchor> link written by hand: the hash names the section (read once, on the client)
  useEffect(() => setHash(window.location.hash), [raw]);
  useEffect(() => setDepth(open ? helpDepth() : 0), [open, raw]);

  useEffect(() => {
    if (!key || target.mode === 'closed') {
      setResult(null);
      return;
    }
    let live = true;
    const input = target.mode === 'id' ? { id: target.id, anchor: target.anchor } : { route: pathname };
    readPanelResult(cache.current, key, () => helpPanelPage(input))
      .then((value) => {
        if (value.state === 'page' && target.mode === 'route') cache.current.set(`${locale}|id|${value.page.id}|`, value);
        if (live) setResult({ key, value });
      })
      .catch(() => live && setResult({ key, value: { state: 'unavailable' } }));
    return () => {
      live = false;
    };
    // target is derived from key's parts
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const current = result && result.key === key ? result.value : null;

  // Help for this page found its article: the address names it, so it can be shared
  useEffect(() => {
    if (target.mode === 'route' && current?.state === 'page') replaceHelp(current.page.id);
  }, [target.mode, current]);

  // The page moves over (wide screens); a phone's sheet keeps the page still behind it
  useEffect(() => {
    const root = document.documentElement;
    if (open && !phone) root.dataset.helpPanel = 'open';
    else delete root.dataset.helpPanel;
    if (open && phone) document.body.style.overflow = 'hidden';
    return () => {
      delete root.dataset.helpPanel;
      document.body.style.overflow = '';
    };
  }, [open, phone]);

  useLayoutEffect(() => {
    if (!open || !phone || !background.current) return;
    if (!opener) rememberOpener();
    const shell = background.current;
    panelRef.current?.focus({ preventScroll: true });
    shell.inert = true;
    return () => { shell.inert = false; };
  }, [open, phone, background]);

  // Focus: to the title when a page shows, at its section when one is named; back to the opener on close
  useLayoutEffect(() => {
    if (!current) return;
    const scroller = scrollerRef.current;
    if (current.state === 'page' && current.anchor) {
      const el = document.getElementById(`${PREFIX}${current.anchor}`);
      titleRef.current?.focus({ preventScroll: true });
      if (el && scroller) scroller.scrollTop = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 8;
    } else {
      if (scroller) scroller.scrollTop = 0;
      (titleRef.current ?? panelRef.current)?.focus({ preventScroll: true });
    }
  }, [current]);

  useEffect(() => {
    if (open) {
      if (!wasOpen.current && !opener) rememberOpener();
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    // The opener, if still on screen; else the header's button, or on a phone (where that is hidden) the Menu button
    const shown = (el: HTMLElement | null) => (el && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' ? el : null);
    const back = shown(opener) ?? shown(document.querySelector<HTMLElement>('[data-testid="help-open"]')) ?? shown(document.querySelector<HTMLElement>('[data-testid="nav-open"]'));
    opener = null;
    back?.focus({ preventScroll: true });
  }, [open]);

  // F1 and ⌘/ (Ctrl /) anywhere; Esc closes while focus is in the panel or nowhere in particular
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F1' || ((e.metaKey || e.ctrlKey) && !e.altKey && e.key === '/')) {
        e.preventDefault();
        toggleHelpForPage();
        return;
      }
      if (e.key !== 'Escape' || !new URL(window.location.href).searchParams.has(HELP_PARAM)) return;
      const active = document.activeElement;
      const inPanel = !!panelRef.current && !!active && panelRef.current.contains(active);
      if (inPanel || !active || active === document.body) {
        e.preventDefault();
        closeHelp();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The phone sheet is modal: Tab stays inside it
  const onSheetKey = (e: ReactKeyboardEvent) => {
    if (!phone || e.key !== 'Tab' || !panelRef.current) return;
    const items = [...panelRef.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"]), summary')].filter((el) => el.offsetParent !== null);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === panelRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  // Help links open in the panel; citations scroll inside it
  const onClick = (e: ReactMouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as HTMLElement).closest('a');
    if (!a || !scrollerRef.current?.contains(a)) return;
    const hrefAttr = a.getAttribute('href') ?? '';
    if (hrefAttr.startsWith(`#${PREFIX}`)) {
      e.preventDefault();
      const el = document.getElementById(hrefAttr.slice(1));
      const scroller = scrollerRef.current;
      if (el && scroller) scroller.scrollTop = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 8;
      return;
    }
    const id = a.dataset.helpId;
    if (!id) return;
    e.preventDefault();
    openHelp(helpParamValue(id, a.dataset.helpAnchor ?? null));
  };

  if (!open) return null;
  const kinds = helpKindLabels(t);
  const page = current?.state === 'page' ? current.page : null;

  return (
    <>
      {phone && <button type="button" tabIndex={-1} aria-label={t('adminHelp.panel.close')} onClick={closeHelp} className="fixed inset-0 z-[55] bg-[var(--aun-scrim)]" />}
      <aside
        ref={panelRef}
        id="admin-help-panel"
        role={phone ? 'dialog' : 'complementary'}
        aria-modal={phone ? true : undefined}
        aria-labelledby="help-panel-title"
        tabIndex={-1}
        onKeyDown={onSheetKey}
        data-testid="help-panel"
        data-help-id={page?.id}
        data-state={current?.state ?? 'loading'}
        className={`help-panel fixed z-[56] flex flex-col bg-surface text-fg shadow-2xl focus:outline-none ${
          phone ? 'inset-x-0 bottom-0 max-h-[88dvh] rounded-t-[var(--aun-radius-card)] border-t border-border' : 'bottom-0 end-0 top-16 w-[var(--help-panel-w)] max-w-full border-s border-border'
        }`}
      >
        <div className="flex h-14 shrink-0 items-center gap-1 border-b border-border px-3">
          <Icon name="help" className="size-5 text-fg-muted" />
          <p className="ms-1 flex-1 truncate font-semibold">{t('adminHelp.panel.label')}</p>
          {depth > 1 && (
            <button type="button" onClick={() => window.history.back()} aria-label={t('adminHelp.panel.back')} className={iconBtn} data-testid="help-panel-back">
              <Icon name="chevron" className="size-5 rotate-180 rtl:rotate-0" />
            </button>
          )}
          {page && (
            <Link href={page.href} aria-label={t('adminHelp.panel.full')} title={t('adminHelp.panel.full')} className={iconBtn} data-testid="help-panel-full-icon">
              <svg data-help-exempt="Inside the labelled full-page link" viewBox="0 0 24 24" aria-hidden="true" focusable="false" className="size-5 fill-none stroke-current rtl:-scale-x-100" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
                <path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6" />
              </svg>
            </Link>
          )}
          <button type="button" onClick={closeHelp} aria-label={t('adminHelp.panel.close')} className={iconBtn} data-testid="help-panel-close">
            <Icon name="close" className="size-5" />
          </button>
        </div>

        <div ref={scrollerRef} onClickCapture={onClick} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4" aria-busy={!current}>
          {!current && (
            <p id="help-panel-title" className="text-fg-muted" role="status">
              {t('adminHelp.panel.loading')}
            </p>
          )}
          {page && current?.state === 'page' && (
            <>
              <HelpCrumbs
                label={t('nav.breadcrumbs')}
                trail={[...(page.area ? [{ href: page.area.href, label: page.area.title }] : []), ...(page.parent ? [{ href: page.parent.href, label: page.parent.title, helpId: page.parent.id }] : [])]}
                current={page.short ?? page.title}
              />
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <h2 id="help-panel-title" ref={titleRef} tabIndex={-1} className="text-2xl font-bold text-fg focus:outline-none">
                  {page.title}
                </h2>
                <HelpKindChip kind={page.kind} label={kinds[page.kind]} />
              </div>
              <div className="mt-2">
                <HelpRoles roles={page.roles} label={t('adminHelp.forRoles')} />
              </div>
              <div className="mt-4">
                <HelpContent blocks={page.body} locale={locale} labels={helpContentLabels(t)} idPrefix={PREFIX} baseLevel={3} />
              </div>
              <HelpLinkList id={`${PREFIX}related`} title={t('adminHelp.panel.related')} links={page.seeAlso.slice(0, 8)} kindLabels={kinds} headingLevel={3} narrow />
              <HelpReferences references={page.references} locale={locale} title={t('adminHelp.references')} note={t('adminHelp.referencesNote')} opensInNewTab={t('adminHelp.opensInNewTab')} idPrefix={PREFIX} headingLevel={3} />
            </>
          )}
          {current?.state === 'no-article' && (
            <>
              <h2 id="help-panel-title" ref={titleRef} tabIndex={-1} className="text-lg font-semibold text-fg focus:outline-none">
                {t('adminHelp.panel.noArticle')}
              </h2>
              {current.area && current.area.pages.length > 0 && (
                <HelpLinkList id={`${PREFIX}related`} title={t('adminHelp.panel.inArea', { area: current.area.title })} links={current.area.pages.slice(0, 12)} kindLabels={kinds} headingLevel={3} narrow />
              )}
            </>
          )}
          {(current?.state === 'unknown' || current?.state === 'unavailable') && (
            <h2 id="help-panel-title" ref={titleRef} tabIndex={-1} className="text-lg font-semibold text-fg focus:outline-none" role="status">
              {current.state === 'unknown' ? t('adminHelp.panel.unknown') : t('adminHelp.panel.failed')}
            </h2>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end border-t border-border px-5 py-3">
          {page ? (
            <Link href={page.href} className="font-semibold text-link underline underline-offset-2 hover:text-link-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded" data-testid="help-panel-full">
              {t('adminHelp.panel.full')}
            </Link>
          ) : (
            <Link href="/help" className="font-semibold text-link underline underline-offset-2 hover:text-link-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded" data-testid="help-panel-home">
              {t('adminHelp.panel.home')}
            </Link>
          )}
        </div>
      </aside>
    </>
  );
}
