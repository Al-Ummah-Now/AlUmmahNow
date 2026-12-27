'use client';

/**
 * The Status page's Subscribers and Webhooks tabs (docs/status-page/README.md "Subscriptions"): email
 * subscriber counts (never addresses) with removal of one address on request, webhooks (add with
 * a signing secret shown once; delete is a soft delete with Undo, then Recently deleted offers
 * Restore and Delete permanently for 30 days) and the recent notifications with their delivery
 * counts and "Send failed again". Every change goes through admin-api /api/status (status:manage,
 * audited).
 */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber, type MessageKey } from '@/i18n/translate';
import { ActionFeedback, ConfirmButton, useContentAction } from '@/components/content/actions';
import { cardClass, fieldClass, primaryButtonClass } from '@/components/ui';
import { smallButtonClass } from '@/components/content/parts';
import { addStatusWebhook, deleteStatusWebhook, purgeStatusWebhook, removeStatusSubscriber, restoreStatusWebhook, retryStatusNotification } from '@/lib/api/status';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { fillNodes } from '@/components/audit/fill';
import type { StatusSubscriptions as Subs } from '@/lib/api/status-types';
import { deliveryErrorKey } from './model';

import { LocalTime } from '@/components/LocalTime';
import { Sep } from '@/components/Sep';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { PageSave } from '@/components/settings';
import type { HelpId } from '@/lib/help/ids';
import { CellTime, CellValue } from '@/components/list/Cell';
const labelClass = 'block text-sm font-medium text-fg mb-1';
const STATE_CLASS: Record<string, string> = { sent: 'text-success-fg', sunk: 'text-success-fg', failed: 'text-danger-fg', queued: 'text-fg-muted', skipped: 'text-fg-muted' };

function Stat({ label, value, testId, help }: { label: string; value: number; testId: string; help: HelpId }) {
  const { locale } = useLanguage();
  return (
    <HelpCard as="div" help={help} className="flex-1 rounded-lg border border-border bg-surface-2 px-4 py-3 min-w-32" data-testid={testId} data-value={value}>
      <p className="text-2xl font-bold tabular-nums text-fg">{formatNumber(value, locale)}</p>
      <p className="text-sm text-fg-muted">{label}</p>
    </HelpCard>
  );
}

function SecretBox({ secret }: { secret: string }) {
  const { t } = useLanguage();
  const [copied, setCopied] = useState(false);
  return (
    <HelpCard as="div" help="status.webhook-secret" className="mt-3 rounded-lg border border-border border-s-4 border-s-warning-fg bg-surface-2 p-3" role="status" data-testid="status-webhook-secret">
      <p className="font-semibold text-fg">{t('statusPage.subs.secretTitle')}</p>
      <p className="text-sm text-fg-muted mb-2">{t('statusPage.subs.secretNote')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <code className="break-all rounded bg-surface px-2 py-1 text-sm text-fg" dir="ltr" data-testid="status-webhook-secret-value">{secret}</code>
        <button
          type="button"
          className={smallButtonClass}
          onClick={() => {
            void navigator.clipboard?.writeText(secret).then(() => setCopied(true), () => setCopied(false));
          }}
        >
          {copied ? t('statusPage.subs.copied') : t('statusPage.subs.copy')}
        </button>
      </div>
    </HelpCard>
  );
}

function Webhooks({ items, deleted }: { items: Subs['webhooks']; deleted: NonNullable<Subs['deletedWebhooks']> }) {
  const { t } = useLanguage();
  const router = useRouter();
  const { run, busy, error, message } = useContentAction();
  const undoable = useUndoableAction();
  const [secret, setSecret] = useState<string | null>(null);
  const deliveryErrorText = (error: string) => {
    const e = deliveryErrorKey(error);
    return e.key === 'statusPage.subs.deliveryHttp' ? t(e.key, { status: e.status }) : t(e.key);
  };

  async function add(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const d = new FormData(form);
    setSecret(null);
    const created = await run('add', () => addStatusWebhook({ name: String(d.get('name') ?? ''), url: String(d.get('url') ?? '') }), { success: t('statusPage.subs.added') });
    if (created) {
      setSecret(created.secret);
      form.reset();
    }
  }

  /** Soft delete, then an Undo toast (restore); also restorable from Recently deleted for 30 days. */
  async function remove(id: string) {
    try {
      await undoable.run({
        action: async () => {
          const done = await run(`del:${id}`, () => deleteStatusWebhook(id));
          // The error is already shown; no Undo offer for a delete that did not happen
          if (!done) throw new Error('delete failed');
          return done;
        },
        undo: async () => {
          const result = await restoreStatusWebhook(id);
          router.refresh();
          if (!result.ok) throw new Error(`restore ${result.status}`);
        },
        message: t('statusPage.subs.webhookDeleted'),
        undoneMessage: t('statusPage.subs.webhookRestored'),
      });
    } catch {
      // shown by run()
    }
  }

  return (
    <div data-testid="status-webhooks">
      <h2 id="status-webhooks-title" className="text-lg font-semibold text-fg">{t('statusPage.subs.webhooksTitle')}</h2>
      <p className="text-sm text-fg-muted mb-3">{t('statusPage.subs.webhooksNote')}</p>
      {items.length === 0 ? (
        <p className="text-fg-muted mb-3" data-testid="status-webhooks-empty">{t('statusPage.subs.webhooksEmpty')}</p>
      ) : (
        <ul className="mb-3 divide-y divide-border rounded-lg border border-border">
          {items.map((w) => (
            <li key={w.id} className="flex items-start justify-between gap-3 p-3" data-testid="status-webhook-row" data-id={w.id}>
              <div className="min-w-0 flex-1">
                <p className="own-dir font-medium text-fg" dir="auto">{w.name}</p>
                <p className="text-sm text-fg-muted break-all" dir="ltr">{w.url}</p>
                <p className="text-sm text-fg-muted">
                  {t('statusPage.subs.lastDelivery')}:{' '}
                  {w.last ? (
                    <>
                      <Tip help="status.delivery-state" className={`font-medium ${STATE_CLASS[w.last.status] ?? ''}`} data-testid="status-webhook-last">{t(`statusPage.subs.deliveryStates.${w.last.status}` as MessageKey)}</Tip><Sep /><LocalTime value={w.last.at} withTime />
                      {w.last.error && w.last.status === 'failed' && <><Sep /><span data-testid="status-webhook-error">{deliveryErrorText(w.last.error)}</span></>}
                    </>
                  ) : (
                    t('statusPage.subs.never')
                  )}
                </p>
              </div>
              <div className="shrink-0">
              <ConfirmButton
                label={t('statusPage.subs.deleteWebhook')}
                title={t('statusPage.subs.deleteTitle', { name: w.name })}
                body={t('statusPage.subs.deleteBody')}
                confirmLabel={t('statusPage.subs.deleteWebhook')}
                danger
                busy={busy === `del:${w.id}`}
                disabled={busy !== null}
                testId={`status-webhook-delete-${w.id}`}
                onConfirm={() => remove(w.id)}
              />
              </div>
            </li>
          ))}
        </ul>
      )}
      {deleted.length > 0 && <DeletedWebhooks items={deleted} busy={busy} run={run} />}
      <form onSubmit={add} className="mt-6 border-t border-border pt-4" data-testid="status-webhook-form">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-[1fr_2fr]">
        <div>
          <label htmlFor="status-webhook-name" className={labelClass}>{t('statusPage.subs.name')}</label>
          <input id="status-webhook-name" name="name" required maxLength={80} className={`${fieldClass} w-full`} data-testid="status-webhook-name" />
        </div>
        <div>
          <label htmlFor="status-webhook-url" className={labelClass}>{t('statusPage.subs.url')}</label>
          <input id="status-webhook-url" name="url" type="url" required maxLength={500} pattern="https://.+" dir="ltr" placeholder="https://" className={`${fieldClass} w-full`} data-testid="status-webhook-url" />
        </div>
        </div>
        <PageSave>
          <ActionFeedback error={error} message={message} testId="status-webhook-feedback" />
          {secret && <SecretBox secret={secret} />}
          <button type="submit" className={primaryButtonClass} disabled={busy !== null} data-testid="status-webhook-add">
          {busy === 'add' ? t('content.working') : t('statusPage.subs.add')}
          </button>
        </PageSave>
      </form>
    </div>
  );
}

/** Webhooks deleted in the last 30 days: Restore, or Delete permanently now (staff passkey). */
function DeletedWebhooks({
  items,
  busy,
  run,
}: {
  items: NonNullable<Subs['deletedWebhooks']>;
  busy: string | null;
  run: ReturnType<typeof useContentAction>['run'];
}) {
  const { t } = useLanguage();
  return (
    <details className="mt-4 rounded-lg border border-border" open data-testid="status-webhooks-deleted">
      <summary className="cursor-pointer select-none px-3 py-2 font-medium text-fg">
        {t('statusPage.subs.deletedWebhooksTitle')} <span className="text-fg-muted tabular-nums">({items.length})</span>
      </summary>
      <ul className="divide-y divide-border border-t border-border">
        {items.map((w) => (
          <li key={w.id} className="flex flex-wrap items-start justify-between gap-3 p-3" data-testid="status-webhook-deleted-row" data-id={w.id}>
            <div className="min-w-0 flex-1">
              <p className="own-dir font-medium text-fg" dir="auto">{w.name}</p>
              <p className="text-sm text-fg-muted break-all" dir="ltr">{w.url}</p>
              <p className="text-sm text-fg-muted">{fillNodes(t('statusPage.purgeAfter'), { date: <LocalTime value={w.purgeAfter} /> })}</p>
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
              <ConfirmButton
                label={t('statusPage.restore')}
                title={t('statusPage.subs.restoreWebhookTitle', { name: w.name })}
                body={t('statusPage.subs.restoreWebhookBody')}
                confirmLabel={t('statusPage.restore')}
                busy={busy === `restore:${w.id}`}
                disabled={busy !== null}
                testId={`status-webhook-restore-${w.id}`}
                onConfirm={() => run(`restore:${w.id}`, () => restoreStatusWebhook(w.id), { success: t('statusPage.subs.webhookRestored') })}
              />
              <ConfirmButton
                label={t('statusPage.purge')}
                title={t('statusPage.subs.purgeWebhookTitle', { name: w.name })}
                body={t('statusPage.subs.purgeWebhookBody')}
                confirmLabel={t('statusPage.purge')}
                danger
                busy={busy === `purge:${w.id}`}
                disabled={busy !== null}
                testId={`status-webhook-purge-${w.id}`}
                onConfirm={() => run(`purge:${w.id}`, () => purgeStatusWebhook(w.id), { success: t('statusPage.subs.webhookPurged') })}
              />
            </div>
          </li>
        ))}
      </ul>
    </details>
  );
}

function RemoveEmail() {
  const { t } = useLanguage();
  const { run, busy, error } = useContentAction();
  const [note, setNote] = useState<string | null>(null);
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    setNote(null);
    const out = await run('remove', () => removeStatusSubscriber(String(new FormData(form).get('email') ?? '')));
    if (out) {
      setNote(out.removed ? t('statusPage.subs.removed') : t('statusPage.subs.notFound'));
      form.reset();
    }
  }
  return (
    <form onSubmit={submit} className="mt-6 border-t border-border pt-4" data-testid="status-remove-form">
      <h3 className="font-semibold text-fg">{t('statusPage.subs.removeTitle')}</h3>
      <p className="text-sm text-fg-muted mb-2">{t('statusPage.subs.removeNote')}</p>
      <div>
        <div>
          <label htmlFor="status-remove-email" className={labelClass}>{t('statusPage.subs.removeLabel')}</label>
          <input id="status-remove-email" name="email" type="email" required maxLength={254} dir="ltr" autoComplete="off" className={`${fieldClass} w-full`} data-testid="status-remove-email" />
        </div>
      </div>
      <PageSave>
        <ActionFeedback error={error} message={note} testId="status-remove-feedback" />
        <button type="submit" className={smallButtonClass} disabled={busy !== null} data-testid="status-remove-submit">
          {busy === 'remove' ? t('content.working') : t('statusPage.subs.removeButton')}
        </button>
      </PageSave>
    </form>
  );
}

function History({ items }: { items: Subs['notifications'] }) {
  const { t, locale } = useLanguage();
  const { run, busy, error, message } = useContentAction();
  if (!items.length) return <p className="text-fg-muted" data-testid="status-notifications-empty">{t('statusPage.subs.historyEmpty')}</p>;
  const retryButton = (n: Subs['notifications'][number], testId = true) =>
    (n.failed > 0 || !n.fannedOutAt) && (
      <button type="button" className={smallButtonClass} disabled={busy !== null} data-testid={testId ? `status-notification-retry-${n.id}` : undefined} onClick={() => void run(`retry:${n.id}`, () => retryStatusNotification(n.id), { success: t('statusPage.subs.retried') })}>
        {busy === `retry:${n.id}` ? t('content.working') : t('statusPage.subs.retry')}
      </button>
    );
  const titleOf = (n: Subs['notifications'][number]) => (locale === 'ar' ? n.titleAr : n.titleEn) ?? t('statusPage.subs.deletedIncident');
  return (
    <div>
      <ActionFeedback error={error} message={message} />
      {/* Phones: one card per notification (the table needs more width than a phone has) */}
      <ul className="space-y-3 md:hidden" aria-label={t('statusPage.subs.historyTitle')}>
        {items.map((n) => (
          <li key={n.id} className="rounded-lg border border-border bg-surface-2 p-3 text-sm">
            <p className="own-dir font-medium text-fg" dir="auto">{titleOf(n)}</p>
            <p className="text-fg-muted">{t(`statusPage.subs.events.${n.event}` as MessageKey)}<Sep /><LocalTime value={n.createdAt} withTime /></p>
            <dl className="mt-2 grid grid-cols-3 gap-2">
              <div><dt className="text-fg-muted">{t('statusPage.subs.recipients')}</dt><dd className="tabular-nums text-fg">{n.fannedOutAt ? formatNumber(n.recipients ?? 0, locale) : t('statusPage.subs.sending')}</dd></div>
              <div><dt className="text-fg-muted">{t('statusPage.subs.delivered')}</dt><dd className="tabular-nums text-fg">{formatNumber(n.sent, locale)}</dd></div>
              <div><dt className="text-fg-muted">{t('statusPage.subs.failed')}</dt><dd className={`tabular-nums ${n.failed ? 'font-semibold text-danger-fg' : 'text-fg'}`}>{n.failed ? <Tip help="status.failed">{formatNumber(n.failed, locale)}</Tip> : formatNumber(n.failed, locale)}</dd></div>
            </dl>
            {n.queued > 0 && <p className="mt-1 text-xs text-fg-muted">{t('statusPage.subs.waiting')}: {formatNumber(n.queued, locale)}</p>}
            {(n.failed > 0 || !n.fannedOutAt) && <div className="mt-2">{retryButton(n, false)}</div>}
          </li>
        ))}
      </ul>
      <div className="relative hidden overflow-x-auto md:block">
      <table className="w-full text-sm" data-testid="status-notifications">
        <caption className="sr-only">{t('statusPage.subs.historyTitle')}</caption>
        <thead>
          <tr className="text-fg-muted">
            <th scope="col" className="p-2 text-start font-medium">{t('statusPage.subs.update')}</th>
            <th scope="col" className="p-2 text-start font-medium">{t('statusPage.subs.when')}</th>
            <th scope="col" className="p-2 text-end font-medium">{t('statusPage.subs.recipients')}</th>
            <th scope="col" className="p-2 text-end font-medium">{t('statusPage.subs.delivered')}</th>
            <th scope="col" className="p-2 text-end font-medium">{t('statusPage.subs.failed')}</th>
            <th scope="col" className="p-2"><span className="sr-only">{t('statusPage.subs.retry')}</span></th>
          </tr>
        </thead>
        <tbody>
          {items.map((n) => {
            const title = titleOf(n);
            return (
              <tr key={n.id} className="border-t border-border align-top" data-testid="status-notification-row" data-id={n.id} data-incident={n.incidentId} data-sent={n.sent} data-failed={n.failed}>
                <th scope="row" className="p-2 text-start font-normal">
                  <span className="own-dir block text-fg" dir="auto">{title}</span>
                  <span className="text-fg-muted">{t(`statusPage.subs.events.${n.event}` as MessageKey)}</span>
                </th>
                <td className="p-2 whitespace-nowrap text-fg-muted"><CellTime value={n.createdAt} /></td>
                <td className="p-2 text-end tabular-nums text-fg-muted"><CellValue value={n.fannedOutAt ? formatNumber(n.recipients ?? 0, locale) : t('statusPage.subs.sending')} /></td>
                <td className="p-2 text-end tabular-nums text-fg">
                  {formatNumber(n.sent, locale)}
                  {n.queued > 0 && <span className="block text-xs text-fg-muted">{t('statusPage.subs.waiting')}: {formatNumber(n.queued, locale)}</span>}
                </td>
                <td className={`p-2 text-end tabular-nums ${n.failed ? 'font-semibold text-danger-fg' : 'text-fg-muted'}`}>{n.failed ? <Tip help="status.failed">{formatNumber(n.failed, locale)}</Tip> : formatNumber(n.failed, locale)}</td>
                <td className="p-2 text-end">{retryButton(n)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
    </div>
  );
}

/** Subscribers: how many, what was sent to them, and the removal of one address on request, last. */
export function StatusSubscribers({ data }: { data: Subs }) {
  const { t } = useLanguage();
  return (
    <HelpCard help="status.subscriptions" className={cardClass} aria-labelledby="status-subs-title" data-testid="status-subscriptions">
      <h2 id="status-subs-title" className="text-lg font-semibold text-fg mb-1">{t('statusPage.subs.title')}</h2>
      <p className="text-sm text-fg-muted mb-4">{t('statusPage.subs.note')}</p>
      <h3 className="font-semibold text-fg">{t('statusPage.subs.emailTitle')}</h3>
      <p className="text-sm text-fg-muted mb-3">{t('statusPage.subs.emailNote')}</p>
      <div className="flex flex-wrap gap-3">
        <Stat label={t('statusPage.subs.active')} value={data.email.active} testId="status-subs-active" help="status.confirmed" />
        <Stat label={t('statusPage.subs.pending')} value={data.email.pending} testId="status-subs-pending" help="status.pending" />
      </div>
      <h3 className="font-semibold text-fg mt-6 mb-2">{t('statusPage.subs.historyTitle')}</h3>
      <History items={data.notifications} />
      <RemoveEmail />
    </HelpCard>
  );
}

/** Webhooks: the ones that receive every update, the recently deleted, and the form that adds one, last. */
export function StatusWebhooks({ data }: { data: Subs }) {
  return (
    <HelpCard help="status.subscriptions" className={cardClass} aria-labelledby="status-webhooks-title" data-testid="status-webhooks-card">
      <Webhooks items={data.webhooks} deleted={data.deletedWebhooks ?? []} />
    </HelpCard>
  );
}
