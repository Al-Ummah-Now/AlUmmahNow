/**
 * The admin guide's text, drawn from a resolved wiki page (lib/help/guide-model.ts): headings, paragraphs,
 * lists, callouts, tables, pictures, citations, the references and the link lists. No hooks, so the
 * article page (server) and the help panel (client) draw the same page the same way.
 *
 * Links to other help pages carry data-help-id/data-help-anchor: the panel opens them in place, the
 * article follows them. External links open in a new tab and say so to screen readers.
 */
import { Fragment } from 'react';
import Link from '@/components/AppLink';
import { isolateLatin } from './bidi';
import { formatNumber } from '@/i18n/translate';
import type { Locale } from '@/i18n/config';
import type { AdminHelpKind, AdminHelpTipKind } from '@al-ummah/shared-types';
import type { HelpBlock, HelpPageLink, HelpPicture, HelpReferenceView, HelpText } from '@/lib/help/guide-model';
import { Icon, type IconName } from '@/components/shell/icons';

export interface HelpContentLabels {
  opensInNewTab: string;
  tipOnPage: Record<AdminHelpTipKind, string>;
  callouts: Record<'note' | 'tip' | 'important' | 'warning' | 'caution', string>;
  reference: (n: number) => string;
  pictureAlt: string;
}

export interface HelpContentProps {
  blocks: HelpBlock[];
  locale: Locale;
  labels: HelpContentLabels;
  /** Element ids inside the panel get a prefix, so they never clash with the page beside it */
  idPrefix?: string;
  /** Heading level the page's ## maps to (the article has its h1; the panel its h2 title) */
  baseLevel?: 2 | 3;
}

const focusRing = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded';
const linkBase = `text-link hover:text-link-hover underline underline-offset-2 ${focusRing}`;

export const helpBadgeTone: Record<string, string> = {
  neutral: 'border-border text-fg-muted',
  info: 'border-[color-mix(in_srgb,var(--color-info-fg)_45%,transparent)] text-info-fg',
  success: 'border-[color-mix(in_srgb,var(--color-success-fg)_45%,transparent)] text-success-fg',
  warning: 'border-[color-mix(in_srgb,var(--color-warning-fg)_45%,transparent)] text-warning-fg',
  danger: 'border-danger-border text-danger-fg',
};

export function ExternalMark({ label }: { label: string }) {
  return (
    <>
      <svg data-help-exempt="The adjacent text announces the external link" viewBox="0 0 24 24" aria-hidden="true" focusable="false" className="ms-1 inline size-[0.85em] shrink-0 fill-none stroke-current align-[-0.05em] rtl:-scale-x-100" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        <path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6" />
      </svg>
      <span className="sr-only"> {label}</span>
    </>
  );
}

function Text({ nodes, props }: { nodes: HelpText[]; props: HelpContentProps }) {
  return (
    <>
      {nodes.map((n, i) => {
        // Arabic articles: each Latin run (SHA-256, a console name) is an unbroken left-to-right isolate (bidi.tsx)
        if (typeof n === 'string') return props.locale === 'ar' ? <Fragment key={i}>{isolateLatin(n, true)}</Fragment> : n;
        switch (n.t) {
          case 'b':
            return <strong key={i} className="font-semibold"><Text nodes={n.c} props={props} /></strong>;
          case 'i':
            return <em key={i}><Text nodes={n.c} props={props} /></em>;
          case 'code':
            return <code key={i} dir="ltr" className="rounded bg-surface-2 px-1 font-mono text-[0.92em]">{n.v}</code>;
          case 'ref':
            return (
              <sup key={i} className="ms-0.5 font-semibold">
                <a href={`#${props.idPrefix ?? ''}ref-${n.n}`} className={`text-link no-underline hover:underline ${focusRing}`} aria-label={props.labels.reference(n.n)}>
                  {formatNumber(n.n, props.locale)}
                </a>
              </sup>
            );
          case 'badge':
            return (
              <span key={i} className={`inline-flex items-center rounded-full border px-2 py-px text-[0.85em] font-semibold leading-5 ${helpBadgeTone[n.tone] ?? helpBadgeTone.neutral}`} data-help-badge={n.tone}>
                <Text nodes={n.c} props={props} />
              </span>
            );
          case 'link':
            if (n.kind === 'external') {
              return (
                <a key={i} href={n.href} target="_blank" rel="noopener noreferrer" className={linkBase}>
                  <Text nodes={n.c} props={props} />
                  <ExternalMark label={props.labels.opensInNewTab} />
                </a>
              );
            }
            return (
              <Link
                key={i}
                href={n.href}
                data-help-id={n.helpId ?? undefined}
                data-help-anchor={n.anchor ?? undefined}
                // A glossary term: dotted, as the frames show; a page: solid
                className={n.kind === 'term' ? `text-link hover:text-link-hover underline decoration-dotted decoration-2 underline-offset-4 ${focusRing}` : linkBase}
              >
                <Text nodes={n.c} props={props} />
              </Link>
            );
        }
      })}
    </>
  );
}

const calloutStyle: Record<string, { cls: string; icon: IconName }> = {
  note: { cls: 'border-s-[color:var(--color-info-fg)]', icon: 'help' },
  tip: { cls: 'border-s-[color:var(--color-success-fg)]', icon: 'spark' },
  important: { cls: 'border-s-[color:var(--color-accent)]', icon: 'flag' },
  warning: { cls: 'border-s-[color:var(--color-warning-fg)]', icon: 'alert' },
  caution: { cls: 'border-s-[color:var(--color-danger-fg)]', icon: 'alert' },
};

function Picture({ picture, props }: { picture: HelpPicture; props: HelpContentProps }) {
  const { src } = picture;
  const pick = (device: 'desktop' | 'phone', scheme: 'dark' | 'light') =>
    src[`${device}.${scheme}`] ?? src[`${device}.${scheme === 'dark' ? 'light' : 'dark'}`] ?? src[`${device === 'desktop' ? 'phone' : 'desktop'}.${scheme}`] ?? src[`${device === 'desktop' ? 'phone' : 'desktop'}.${scheme === 'dark' ? 'light' : 'dark'}`];
  const alt = picture.caption ?? props.labels.pictureAlt;
  return (
    <figure className="my-5" data-testid="help-picture" data-picture={picture.id}>
      {(['light', 'dark'] as const).map((scheme) => (
        <picture key={scheme} className={scheme === 'dark' ? 'help-pic-dark' : 'help-pic-light'}>
          <source media="(max-width: 767px)" srcSet={pick('phone', scheme)} />
          <img src={pick('desktop', scheme)} alt={alt} loading="lazy" decoding="async" className="w-full rounded-[var(--aun-radius-card)] border border-border" />
        </picture>
      ))}
      {picture.caption && <figcaption className="mt-2 text-sm text-fg-muted">{picture.caption}</figcaption>}
    </figure>
  );
}

function Blocks({ blocks, props, nested = false }: { blocks: HelpBlock[]; props: HelpContentProps; nested?: boolean }) {
  const pre = props.idPrefix ?? '';
  const base = props.baseLevel ?? 2;
  return (
    <>
      {blocks.map((b, i) => {
        switch (b.t) {
          case 'h': {
            const level = Math.min(6, base + (b.level - 2));
            const H = `h${level}` as 'h2';
            const big = b.level === 2;
            return (
              <div key={i} className={`${big ? 'mt-8 border-b border-border pb-2' : 'mt-6'} flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 first:mt-0`}>
                <H id={`${pre}${b.id}`} tabIndex={-1} className={`scroll-mt-24 ${big ? 'text-xl font-semibold' : 'text-lg font-semibold'} text-fg focus:outline-none`}>
                  <Text nodes={b.c} props={props} />
                </H>
                {!nested && b.tips.length > 0 && (
                  <span className="flex flex-wrap items-center gap-2 text-sm text-fg-muted" data-testid="help-tip-on-page">
                    {b.tips.slice(0, 3).map((tip) => (
                      <span key={tip.id} className="inline-flex items-center gap-1.5">
                        <span aria-hidden="true" className="grid size-[1.15rem] place-items-center rounded-full border border-current text-[0.7rem] font-bold">!</span>
                        {props.labels.tipOnPage[tip.kind]}
                        <code data-help-exempt="literal setting ID in the help directory" dir="ltr" className="rounded bg-surface-2 px-1.5 font-mono text-xs text-fg">{tip.id}</code>
                      </span>
                    ))}
                  </span>
                )}
              </div>
            );
          }
          case 'p':
            return <p key={i} className="mt-3 leading-7 text-fg"><Text nodes={b.c} props={props} /></p>;
          case 'ul':
          case 'ol': {
            const L = b.t;
            return (
              <L key={i} start={b.t === 'ol' && b.start && b.start !== 1 ? b.start : undefined} className={`mt-3 space-y-1.5 ps-6 leading-7 text-fg ${b.t === 'ul' ? 'list-disc' : 'list-decimal'}`}>
                {b.items.map((item, j) => (
                  <li key={j}>
                    <Text nodes={item.c} props={props} />
                    {item.sub && <Blocks blocks={[item.sub]} props={props} nested />}
                  </li>
                ))}
              </L>
            );
          }
          case 'quote':
            return (
              <blockquote key={i} className="mt-3 border-s-4 border-border ps-4 text-fg-muted">
                <Blocks blocks={b.c} props={props} nested />
              </blockquote>
            );
          case 'callout': {
            const style = calloutStyle[b.kind] ?? calloutStyle.note;
            return (
              <aside key={i} aria-label={props.labels.callouts[b.kind]} className={`mt-4 rounded-lg border border-border border-s-4 bg-surface-2 px-4 py-3 ${style.cls}`} data-callout={b.kind}>
                <p className="flex items-center gap-2 text-sm font-semibold text-fg">
                  <Icon name={style.icon} className="size-4" />
                  {props.labels.callouts[b.kind]}
                </p>
                <div className="[&>*:first-child]:mt-1">
                  <Blocks blocks={b.c} props={props} nested />
                </div>
              </aside>
            );
          }
          case 'table':
            return (
              // Wide tables scroll inside their own box, which the keyboard can reach
              <div key={i} className="relative mt-4 overflow-x-auto rounded-lg border border-border" tabIndex={0}>
                <table className="aun-free w-full border-collapse text-sm">
                  <thead className="bg-surface-2">
                    <tr>
                      {b.head.map((cell, j) => (
                        <th key={j} scope="col" className={`px-3 py-2 font-semibold text-fg ${b.align[j] === 'center' ? 'text-center' : b.align[j] === 'end' ? 'text-end' : 'text-start'}`}>
                          <Text nodes={cell} props={props} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((row, r) => (
                      <tr key={r} className="border-t border-border">
                        {row.map((cell, j) => (
                          <td key={j} className={`px-3 py-2 align-top text-fg ${b.align[j] === 'center' ? 'text-center' : b.align[j] === 'end' ? 'text-end' : 'text-start'}`}>
                            <Text nodes={cell} props={props} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'codeblock':
            return (
              <pre data-help-exempt="Code example in a guide article" key={i} dir="ltr" className="mt-4 overflow-x-auto rounded-lg border border-border bg-surface-2 p-3 font-mono text-sm text-fg" tabIndex={0}>
                <code>{b.v}</code>
              </pre>
            );
          case 'picture':
            return <Picture key={i} picture={b.picture} props={props} />;
        }
      })}
    </>
  );
}

export function HelpContent(props: HelpContentProps) {
  return (
    <div className="help-content" data-testid="help-content">
      <Blocks blocks={props.blocks} props={props} />
    </div>
  );
}

const providerTone: Record<string, string> = {
  orange: 'bg-surface-2 text-warning-fg',
  blue: 'bg-surface-2 text-info-fg',
  green: 'bg-surface-2 text-success-fg',
  gold: 'bg-accent text-on-accent',
  neutral: 'bg-fg text-bg',
};

/** References: numbered as the citations, each naming its source and why it is cited. */
export function HelpReferences({ references, locale, title, note, opensInNewTab, idPrefix = '', headingLevel = 2 }: { references: HelpReferenceView[]; locale: Locale; title: string; note: string; opensInNewTab: string; idPrefix?: string; headingLevel?: 2 | 3 }) {
  if (!references.length) return null;
  const H = `h${headingLevel}` as 'h2';
  return (
    <section aria-labelledby={`${idPrefix}references`} className="mt-10" data-testid="help-references">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-border pb-2">
        <H id={`${idPrefix}references`} tabIndex={-1} className="scroll-mt-24 text-xl font-semibold text-fg focus:outline-none">{title}</H>
        <p className="text-sm text-fg-muted">{note}</p>
      </div>
      <ol className="mt-2">
        {references.map((r) => (
          <li key={r.n} id={`${idPrefix}ref-${r.n}`} className="grid scroll-mt-24 grid-cols-[2rem_minmax(0,1fr)] gap-x-2 border-b border-border py-4 last:border-b-0" data-testid="help-reference">
            <span className="font-semibold text-link" aria-hidden="true">{formatNumber(r.n, locale)}</span>
            <div className="min-w-0">
              <p className="flex items-center gap-2 text-sm font-semibold text-fg">
                <span aria-hidden="true" dir="ltr" className={`grid h-5 min-w-5 place-items-center rounded px-1 text-[0.65rem] font-bold ${providerTone[r.provider.tone] ?? providerTone.neutral}`}>{r.provider.badge}</span>
                {r.provider.name}
              </p>
              <a href={r.url} target="_blank" rel="noopener noreferrer" className={`mt-1 inline-block ${linkBase}`}>
                {r.title}
                <ExternalMark label={opensInNewTab} />
              </a>
              <p dir="ltr" className="truncate text-start text-sm text-fg-muted rtl:text-end">{r.display}</p>
              {r.why && <p className="mt-1 text-sm text-fg">{r.why}</p>}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

export const helpKindIcon: Record<AdminHelpKind, IconName> = { page: 'file', task: 'check', runbook: 'activity', glossary: 'list', guide: 'help', 'whats-new': 'spark' };

/** See also, What links here, Related: help pages with their kind. */
/** `narrow`: one column whatever the screen width (the help panel is 440px wide on any screen). */
export function HelpLinkList({ id, title, links, kindLabels, headingLevel = 2, narrow = false }: { id: string; title: string; links: HelpPageLink[]; kindLabels: Record<AdminHelpKind, string>; headingLevel?: 2 | 3; narrow?: boolean }) {
  if (!links.length) return null;
  const H = `h${headingLevel}` as 'h2';
  return (
    <section aria-labelledby={id} className="mt-10" data-testid={`help-links-${id.replace(/^.*?(see-also|links-here|related)$/, '$1')}`}>
      <H id={id} tabIndex={-1} className="scroll-mt-24 border-b border-border pb-2 text-xl font-semibold text-fg focus:outline-none">{title}</H>
      <ul className={`mt-3 grid gap-x-6 gap-y-2 ${narrow ? '' : 'sm:grid-cols-2'}`}>
        {links.map((l) => (
          <li key={l.id} className="flex min-w-0 items-center gap-2">
            <Icon name={helpKindIcon[l.kind]} className="size-4 text-fg-muted" />
            <Link href={l.href} data-help-id={l.id} className={`min-w-0 truncate ${linkBase}`}>
              {l.title}
            </Link>
            <span className="sr-only">({kindLabels[l.kind]})</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The kind of a page beside its title: Page, Runbook, Glossary… */
export function HelpKindChip({ kind, label }: { kind: AdminHelpKind; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-2 px-2 py-0.5 text-sm font-semibold text-fg" data-testid="help-kind" data-kind={kind}>
      <Icon name={helpKindIcon[kind]} className="size-3.5" />
      {label}
    </span>
  );
}

/** Who can use what a page explains (AH-D5: every admin reads every page; the tag says who acts). */
export function HelpRoles({ roles, label }: { roles: string[]; label: string }) {
  if (!roles.length) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-sm" data-testid="help-roles">
      <span className="text-fg-muted">{label}</span>
      {roles.map((r) => (
        <span data-help-exempt="Role name printed in the guide" key={r} className="rounded-full border border-border px-2 py-px text-xs font-semibold text-fg">{r}</span>
      ))}
    </span>
  );
}
