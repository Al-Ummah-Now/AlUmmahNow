'use client';

/** What a row of a list of women blurred can do: open the case of a file, which has none until somebody asks, and have its check tried again. */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { linkClass, secondaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { openBlurCase, tryBlurCheckAgain } from '@/lib/api/blur-women';
import type { BlurKind } from '@/lib/api/blur-women-types';
import { refusalKey } from './text';

const message = 'mt-1 block max-w-prose text-sm text-fg';

export function OpenFile({ kind, subject, name }: { kind: BlurKind; subject: string; name: string }) {
  const { t } = useLanguage();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<MessageKey | null>(null);
  const open = async () => {
    setBusy(true);
    setSaid(null);
    const r = await openBlurCase(kind, subject).catch(() => ({ ok: false as const, status: 500, reason: null }));
    if (r.ok) router.push(`/moderation/review/women/${encodeURIComponent(r.data.id)}`);
    else {
      setSaid(refusalKey(r.reason));
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" onClick={() => void open()} disabled={busy} className={`${linkClass} own-dir break-words text-start underline`} data-testid="women-open"><bdi>{name}</bdi></button>
      <span role="status" className={`${message} empty:hidden`} data-testid="women-open-said">{said && t(said)}</span>
    </>
  );
}

export function TryAgain({ kind, subject, name, onDone }: { kind: BlurKind; subject: string; name?: string; onDone?: () => void }) {
  const { t } = useLanguage();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<MessageKey | null>(null);
  const again = async () => {
    setBusy(true);
    setSaid(null);
    const r = await tryBlurCheckAgain(kind, subject).catch(() => ({ ok: false as const, status: 500, reason: null }));
    setSaid(!r.ok ? refusalKey(r.reason) : r.data.now === 'long' ? 'blurWomen.againLong' : r.data.now === 'waiting' ? 'blurWomen.againDone' : null);
    setBusy(false);
    if (!r.ok || r.data.now === 'long') return;
    if (onDone) onDone();
    else router.refresh();
  };
  return (
    <div>
      <button type="button" onClick={() => void again()} disabled={busy || said === 'blurWomen.againDone'} className={secondaryButtonClass} aria-label={name ? t('blurWomen.againNamed', { name }) : undefined} data-testid="women-again">{t('blurWomen.again')}</button>
      <span role="status" className={`${message} empty:hidden`} data-testid="women-again-said">{said && t(said)}</span>
    </div>
  );
}
