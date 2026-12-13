'use client';

/**
 * An import that differs from the creator's own captions (shared-types PendingSubtitle): viewers still
 * see the current ones, and the creator uses the imported file instead or keeps theirs. Either way one
 * version is deleted, so both ask first; the import can be downloaded to compare.
 */
import React, { useState } from 'react';
import { dateTimeFormat, fillTemplate, type PendingSubtitle } from '@al-ummah/shared-types';
import { Download, FileInput, Loader2 } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { decidePendingSubtitle } from '@/lib/api/subtitles';
import { reportError } from '@/lib/errors/reporter';
import { downloadCaptionFile } from './caption-download';

export interface PendingCaptionImportProps {
  videoId: string;
  channelId: string;
  pending: PendingSubtitle;
  languageLabel: string;
  /** Used or discarded: the tracks and imports are read again */
  onDecided: () => void | Promise<void>;
}

const button = 'inline-flex h-10 items-center justify-center gap-1.5 rounded-md px-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';
const secondary = `${button} border border-border bg-background text-foreground hover:bg-muted aun-disabled-secondary`;

export default function PendingCaptionImport({ videoId, channelId, pending, languageLabel, onDecided }: PendingCaptionImportProps) {
  const { t, lang } = useLanguage();
  const tp = t.captions.pending;
  const { confirm, dialog } = useConfirm();
  const [busy, setBusy] = useState<'use' | 'keep' | 'download' | null>(null);
  const [failed, setFailed] = useState(false);
  const named = (text: string) => text.replace('{language}', languageLabel);

  const fail = (action: string, status: number) => {
    setFailed(true);
    reportError(new Error(`caption import ${action} failed: ${status}`), { shown: true, status, extra: { videoId, language: pending.language } });
  };

  const decide = async (use: boolean) => {
    const yes = await confirm({
      title: named(use ? tp.useTitle : tp.keepTitle),
      description: named(use ? tp.useBody : tp.keepBody),
      confirmLabel: use ? tp.use : tp.keep,
      cancelLabel: t.common.cancel,
      danger: true,
    });
    if (!yes) return;
    setBusy(use ? 'use' : 'keep');
    setFailed(false);
    const result = await decidePendingSubtitle(videoId, pending.language, use, { channelId }).catch(() => ({ success: false, status: 0 }));
    // 404: decided elsewhere (another tab or team member); the list read again shows that
    if (result.success || result.status === 404) await onDecided();
    else fail(use ? 'use' : 'keep', result.status);
    setBusy(null);
  };

  const download = async () => {
    setBusy('download');
    setFailed(false);
    const result = await downloadCaptionFile({ videoId, language: pending.language, format: pending.format, source: 'import' });
    if (result.ok === false) fail('download', result.status);
    setBusy(null);
  };

  const spinner = <Loader2 className="h-4 w-4 animate-spin" aria-hidden />;
  return (
    <section
      aria-label={named(tp.title)}
      data-testid="caption-import-pending"
      data-language={pending.language}
      className="space-y-3 rounded-xl border border-dashed border-brand-edge bg-brand-soft p-4"
    >
      <div className="flex items-start gap-3">
        <FileInput className="mt-0.5 h-5 w-5 shrink-0 text-brand-ink" aria-hidden />
        <div className="space-y-1">
          <h4 className="text-sm font-semibold text-foreground">{named(tp.title)}</h4>
          <p className="text-xs text-muted-foreground [text-wrap:balance]">{tp.body}</p>
          <p className="text-xs text-muted-foreground">
            {fillTemplate(lang, tp.details, {
              date: dateTimeFormat(lang === 'ar' ? 'ar' : 'en-US', { year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(pending.addedAt)),
              count: pending.cues,
            })}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          data-testid="caption-import-use"
          onClick={() => void decide(true)}
          disabled={!!busy}
          className={`${button} bg-brand font-medium text-on-brand hover:bg-brand-hover aun-disabled-primary`}
        >
          {busy === 'use' && spinner}
          {tp.use}
        </button>
        <button type="button" data-testid="caption-import-keep" onClick={() => void decide(false)} disabled={!!busy} className={secondary}>
          {busy === 'keep' && spinner}
          {tp.keep}
        </button>
        <button type="button" data-testid="caption-import-download" onClick={() => void download()} disabled={!!busy} className={secondary}>
          {busy === 'download' ? spinner : <Download className="h-4 w-4" aria-hidden />}
          {tp.download}
        </button>
      </div>
      {failed && (
        <p role="alert" className="text-xs text-[var(--fanous-color-error-text)]">
          {t.captions.tracks.actionFailed}
        </p>
      )}
      {dialog}
    </section>
  );
}
