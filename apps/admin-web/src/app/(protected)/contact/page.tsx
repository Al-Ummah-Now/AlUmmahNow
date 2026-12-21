import Link from '@/components/AppLink';
import { getContactCounts, listContactMessages } from '@/lib/api/admin';
import type { ContactCounts, ContactListResponse } from '@/lib/api/types';
import { getAdminSession } from '@/lib/auth';
import { canUseContactInbox } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import { formatCount } from '@/i18n/translate';
import { ErrorAlert, linkClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { TablePager } from '@/components/list/TablePager';
import { tablePageSize } from '@/lib/list/page-size-server';
import { trashHref } from '@/lib/trash';
import { ContactFilterBar } from './ContactFilterBar';
import { ContactInbox } from './ContactInbox';
import { LiveRefresh } from '@/components/LiveRefresh';
import { hasContactFilters, parseContactFilters, type ContactViewId } from './filters';
import { Sep } from '@/components/Sep';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** The views' counts, from the status counts (not narrowed by search or other filters). */
function viewCounts(c: ContactCounts | null): Partial<Record<ContactViewId, number | null>> {
  if (!c) return { all: null, unread: null, open: null, in_progress: null, spam: null, send_failed: null };
  return {
    all: c.open + c.in_progress + c.replied + c.closed + c.spam,
    unread: c.unread,
    open: c.open,
    in_progress: c.in_progress,
    spam: c.spam,
    send_failed: c.send_failed,
  };
}

export default async function ContactInboxPage({ searchParams }: PageProps) {
  const sp = await searchParams;
  const filters = parseContactFilters(sp);
  const pageSize = await tablePageSize('contact', sp);
  const { t, locale } = await getI18n();
  const session = await getAdminSession();

  if (!canUseContactInbox(session?.user.role)) {
    return <ErrorAlert testId="contact-no-access">{t('contact.noAccess')}</ErrorAlert>;
  }

  const [list, counts] = await Promise.all([
    listContactMessages({
      status: filters.status,
      topic: filters.topic,
      from: filters.from,
      to: filters.to,
      q: filters.q,
      assignee: filters.assignee,
      read: filters.read,
      limit: pageSize,
      offset: (filters.page - 1) * pageSize,
    }).catch((e: unknown) => {
      logger.error('[contact] Failed to load messages', { error: e instanceof Error ? e.message : String(e) });
      return null as ContactListResponse | null;
    }),
    getContactCounts().catch((e: unknown) => {
      logger.warn('[contact] Counts unavailable', { error: e instanceof Error ? e.message : String(e) });
      return null;
    }),
  ]);
  const data = list;

  return (
    <div className="min-w-0">
      {/* A message arriving or changed anywhere refreshes the list, its counts and the nav badge */}
      <LiveRefresh topics={['moderation']} queues={['contact']} />
      <div className="mb-6">
        <h1 className="text-3xl font-bold text-fg">{t('contact.title')}</h1>
        <p className="text-fg-muted mt-1">
          {t('contact.subtitle')}
          {data && (
            <span data-testid="contact-total" data-total={data.total}>
              <Sep />
              {formatCount(data.total, 'message', locale)}
            </span>
          )}
        </p>
        <Link href={trashHref('contact-message')} className={`${linkClass} text-sm`} data-testid="contact-recently-deleted">
          {t('trash.link')}
        </Link>
      </div>

      <div className="mb-6">
        <ContactFilterBar filters={filters} active={hasContactFilters(filters)} />
      </div>

      {!data && <ErrorAlert testId="contact-error">{t('contact.loadFailed')}</ErrorAlert>}

      {data && (
        <ContactInbox
          messages={data.messages}
          filters={filters}
          viewerId={session?.user.id ?? null}
          canManage
          counts={viewCounts(counts)}
        />
      )}

      {data && data.messages.length === 0 && (
        <div data-help-exempt="empty state, not a card" className="bg-surface border border-border rounded-lg p-8 text-center text-fg-muted mt-4" data-testid="contact-empty">
          {t('contact.empty')}
        </div>
      )}

      {data && <TablePager table="contact" position={{ kind: 'page', page: filters.page, total: data.total }} pageSize={pageSize} shown={data.messages.length} />}
    </div>
  );
}
