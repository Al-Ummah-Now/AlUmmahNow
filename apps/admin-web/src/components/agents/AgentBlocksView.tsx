'use client';

import { useId, useState } from 'react';
import { parseDenyTarget } from '@al-ummah/shared-types';
import type { AgentBlock, AgentBlockKind } from '@/lib/api/agents';
import { useLanguage } from '@/i18n/I18nProvider';
import { cardClass, ErrorAlert, fieldClass } from '@/components/ui';
import { Chip, EmptyState, dangerButtonClass, smallButtonClass } from '@/components/content/parts';
import { stackTable } from '@/components/stack-table';
import { UserName } from '@/components/audit/UserName';
import { LocalTime } from '@/components/LocalTime';
import { useAgentBlock, type SetAgentBlock } from './useAgentBlock';
import { appLabel } from './app-label';
import { FormDialog, PageSave, RelatedSettings, SETTING_SECTION_CLASS, settingAnchorId } from '@/components/settings';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';

const TH = 'text-start px-3 sm:px-4 py-3 text-fg-muted font-medium whitespace-nowrap text-sm';
const TD = 'px-3 sm:px-4 py-3 align-top text-sm';

/**
 * The block list (agent kill switch): blocked apps (client ids) and domains, who blocked them,
 * when and why, Unblock; and the form to block one. A domain block covers its subdomains and
 * every app whose id is a link on it. Changes apply at once, with Undo.
 */
export function AgentBlocksView({ blocks, canManage, setBlock }: { blocks: AgentBlock[] | null; canManage: boolean; setBlock: SetAgentBlock }) {
  const { t } = useLanguage();
  const ids = useId();
  const { change, busy, error } = useAgentBlock(setBlock);
  const [kind, setKind] = useState<AgentBlockKind>('client');
  const [value, setValue] = useState('');
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  const target = parseDenyTarget(kind, value);
  const invalid = touched && !target;

  async function submit(e: React.FormEvent, close: () => void) {
    e.preventDefault();
    setTouched(true);
    if (!target) return;
    if (await change(kind, target, true, reason.trim() || null)) {
      setValue('');
      setReason('');
      setTouched(false);
      close();
    }
  }

  return (
    <HelpCard help="operations.agent-blocks" id={settingAnchorId('operations-agents')} className={`${cardClass} ${SETTING_SECTION_CLASS}`} aria-labelledby={`${ids}-title`} data-testid="agent-blocks">
      <h2 id={`${ids}-title`} className="text-lg font-semibold text-fg mb-1">{t('agents.blocksTitle')}</h2>
      <p className="text-sm text-fg-muted mb-4 max-w-prose">{t('agents.blocksHint')}</p>
      {error && <ErrorAlert testId="agent-blocks-error">{error}</ErrorAlert>}
      {blocks === null ? (
        <ErrorAlert testId="agent-blocks-failed">{t('agents.blocksLoadFailed')}</ErrorAlert>
      ) : blocks.length === 0 ? (
        <EmptyState>{t('agents.blocksEmpty')}</EmptyState>
      ) : (
        <div className="relative border border-border rounded-lg overflow-x-auto">
          <table {...stackTable.table} className={`w-full ${stackTable.className}`} data-testid="agent-blocks-table">
            <caption className="sr-only">{t('agents.blocksTitle')}</caption>
            <thead {...stackTable.rowgroup} className="border-b border-border">
              <tr {...stackTable.row}>
                <th {...stackTable.columnheader} className={TH} scope="col">{t('agents.colBlocked')}</th>
                <th {...stackTable.columnheader} className={TH} scope="col">{t('agents.colBy')}</th>
                <th {...stackTable.columnheader} className={TH} scope="col">{t('agents.colReason')}</th>
                <th {...stackTable.columnheader} className={TH} scope="col"><span className="sr-only">{t('content.actions')}</span></th>
              </tr>
            </thead>
            <tbody {...stackTable.rowgroup}>
              {blocks.map((b) => {
                // A link-shaped app id reads as its host, then its path (never one long line broken mid-word)
                const label = b.kind === 'client' ? appLabel(b.target) : { name: b.target, detail: null };
                return (
                <tr {...stackTable.row} key={`${b.kind}:${b.target}`} className="border-b border-border last:border-0" data-testid="agent-block-row" data-kind={b.kind}>
                  <th {...stackTable.rowheader} scope="row" className={`${TD} text-start font-normal`}>
                    {label.detail ? <Tip text={b.target} dir="ltr" className="block w-fit font-medium text-fg break-all">{label.name}</Tip> : <span className="block font-medium text-fg break-all" dir="ltr">{label.name}</span>}
                    {label.detail && <span className="block text-xs font-mono text-fg-muted break-all" dir="ltr">{label.detail}</span>}
                    <Chip tone="bad" help="operations.agent-status">{t(b.kind === 'client' ? 'agents.kindApp' : 'agents.kindDomain')}</Chip>
                  </th>
                  <td {...stackTable.cell(t('agents.colBy'))} className={`${TD} text-fg-muted`}>
                    {b.by ? <UserName id={b.by} showEmail={false} /> : null}
                    {b.at ? <span className="block text-xs"><LocalTime value={b.at} withTime /></span> : null}
                  </td>
                  <td {...stackTable.cell(t('agents.colReason'))} className={`${TD} text-fg`}>{b.reason || <span className="text-fg-muted">{t('agents.noReason')}</span>}</td>
                  <td {...stackTable.cell(t('content.actions'))} className={`${TD} empty:hidden`}>
                    {canManage && (
                      <button type="button" className={smallButtonClass} disabled={busy !== null} onClick={() => void change(b.kind, b.target, false)} data-testid="agent-unblock">
                        {t('agents.unblock')}
                      </button>
                    )}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {canManage && (
        <div className="mt-4">
        <FormDialog label={t('agents.blockTitle')} title={t('agents.blockTitle')} testId="agent-block">
        {(close) => (
        <form onSubmit={(e) => void submit(e, close)} noValidate className="flex flex-col gap-3" aria-label={t('agents.blockTitle')} data-testid="agent-block-form">
          <fieldset className="flex flex-wrap gap-4">
            <legend className="sr-only">{t('agents.blockKind')}</legend>
            {(['client', 'domain'] as const).map((k) => (
              <label key={k} className="flex items-center gap-2 text-sm text-fg">
                <input type="radio" name={`${ids}-kind`} checked={kind === k} onChange={() => setKind(k)} className="h-4 w-4 accent-accent" data-testid={`agent-block-kind-${k}`} />
                {t(k === 'client' ? 'agents.kindAppLong' : 'agents.kindDomainLong')}
              </label>
            ))}
          </fieldset>
          <div className="grid gap-3">
            <label className="flex flex-col gap-1 text-sm text-fg-muted">
              <span className="text-fg font-medium">{t(kind === 'client' ? 'agents.clientId' : 'agents.domain')}</span>
              <input
                type="text"
                value={value}
                autoComplete="off"
                spellCheck={false}
                dir="ltr"
                placeholder={kind === 'client' ? 'https://app.example.com/oauth/client.json' : 'example.com'}
                onChange={(e) => setValue(e.target.value)}
                aria-invalid={invalid || undefined}
                aria-describedby={`${ids}-value-help${invalid ? ` ${ids}-value-error` : ''}`}
                className={fieldClass}
                data-testid="agent-block-value"
              />
              <span id={`${ids}-value-help`} className="text-xs">{t(kind === 'client' ? 'agents.clientIdHelp' : 'agents.domainHelp')}</span>
              {invalid && (
                <span id={`${ids}-value-error`} className="text-xs text-danger-fg" data-testid="agent-block-value-error">
                  {t(kind === 'client' ? 'agents.errorClientId' : 'agents.errorDomain')}
                </span>
              )}
            </label>
            <label className="flex flex-col gap-1 text-sm text-fg-muted">
              <span className="text-fg font-medium">{t('agents.reason')}</span>
              <input type="text" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} className={fieldClass} data-testid="agent-block-reason" />
              <span className="text-xs">{t('agents.blockReasonHelp')}</span>
            </label>
          </div>
          <PageSave className="!mt-2">
            {error && <ErrorAlert testId="agent-block-error">{error}</ErrorAlert>}
            <button type="submit" disabled={busy !== null} className={dangerButtonClass} data-testid="agent-block-submit">
              {t('agents.block')}
            </button>
          </PageSave>
        </form>
        )}
        </FormDialog>
        </div>
      )}
      <RelatedSettings settingId="operations-agents" />
    </HelpCard>
  );
}
