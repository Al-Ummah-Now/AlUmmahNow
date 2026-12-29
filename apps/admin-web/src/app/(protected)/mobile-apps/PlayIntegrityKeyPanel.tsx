'use client';

/**
 * Mobile apps → Android → the Google service account key Play Integrity uses. Super admins set, test
 * and remove it; every admin sees its state. Built like the DeepL key on Caption settings
 * (components/captions/DeeplKeyPanel.tsx): the JSON key is pasted or read from its file once, sent to
 * admin-api (which seals and tests it) and cleared from the field. It is never pre-filled, echoed,
 * kept in state after the save or logged. The card shows the service account's email, who set it
 * and when, and the last test.
 *
 * It sits inside the Mobile apps <form>, so it has no form of its own: its buttons are plain buttons,
 * Remove's confirm dialog is portalled to <body>, and a submit from it never reaches the page's Save.
 */
import { RefText } from '@/components/RefText';
import { SecretTextarea } from '@/components/forms/SecretField';
import { useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { checkPlayIntegrityKey, PLAY_INTEGRITY_KEY_MAX_LENGTH, type PlayIntegrityKeyProblem, type PlayIntegrityKeyView, type PlayIntegrityTestCode } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { type MessageKey } from '@/i18n/translate';
import { opsFormats } from '@/app/(protected)/operations/model';
import { keepTimeTogether } from '@/i18n/time-together';
import { ConfirmDialog } from '@/components/content/actions';
import { dangerButtonClass, smallButtonClass } from '@/components/content/parts';
import { cardClass, fieldClass } from '@/components/ui';
import { EditorDialog } from '@/components/settings/FormDialog';
import { HelpCard } from '@/components/help/HelpCard';
import { HelpTip } from '@/components/help/HelpTip';
import { Tip } from '@/components/help/Tip';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';
import { removePlayIntegrityKey, savePlayIntegrityKey, testPlayIntegrityKey, type PlayIntegrityKeyResult } from '@/lib/api/admin';
import type { ActionResult } from '@/lib/api/errors';
import { reportError } from '@/lib/errors/reporter';
import { logger } from '@/lib/logger-client';

/** ok: done; failed: done, but Google refused (the result above says why); error: the request itself failed */
type Feedback = { kind: 'ok' | 'failed' | 'error'; text: string } | null;
type State = 'set' | 'unset' | 'binding' | 'unreadable' | 'refused';
type Test = { ok: boolean; code: PlayIntegrityTestCode };
const KNOWN_CODES = ['forbidden', 'not_set', 'invalid_key', 'not_configured', 'in_use'] as const;
const EMPTY: PlayIntegrityKeyView = { set: false, clientEmail: null, updatedBy: null, updatedByName: null, updatedAt: null, test: null, source: null };

export const PLAY_INTEGRITY_KEY_ANCHOR = 'play-integrity-key';

export function PlayIntegrityKeyPanel({ view, canManage, keyProblem = false }: { view: PlayIntegrityKeyView | null | undefined; canManage: boolean; keyProblem?: boolean }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const ids = useId();
  const key = view ?? EMPTY;
  const [value, setValue] = useState('');
  const [problem, setProblem] = useState<PlayIntegrityKeyProblem | 'file' | null>(null);
  const [busy, setBusy] = useState<'save' | 'test' | 'remove' | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [fresh, setFresh] = useState<Test | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [editing, setEditing] = useState(false);

  // The newest test: one just made on this page, else the stored one
  const test: Test | null = fresh ?? key.test;
  // A key Google refused is shown as that, never as a healthy "Set"
  const state: State = !key.set ? (key.source === 'binding' ? 'binding' : 'unset') : key.unreadable ? 'unreadable' : test?.code === 'refused' || test?.code === 'bad_private_key' ? 'refused' : 'set';
  const f = opsFormats(locale);
  const when = (iso: string) => keepTimeTogether(f.time(iso));
  const k = (name: string) => `mobileApps.playIntegrityKey.${name}` as MessageKey;

  function describe(result: Extract<ActionResult<unknown>, { ok: false }>, action: string): string {
    if (result.status === 401) return t('errors.notAuthenticated');
    if (result.code && (KNOWN_CODES as readonly string[]).includes(result.code)) return t(k(`errors.${result.code}`));
    if (result.status === 403) return t(k('errors.forbidden'));
    const ref = reportError(new Error(`Play Integrity key ${action} failed: ${result.status} ${result.code ?? ''}`.trim()), { kind: 'fetch', status: result.status, shown: true });
    return t(k('errors.failed'), { ref });
  }

  async function run(action: 'save' | 'test' | 'remove', call: () => Promise<ActionResult<PlayIntegrityKeyResult>>, success: (data: PlayIntegrityKeyResult) => string): Promise<PlayIntegrityKeyResult | null> {
    setBusy(action);
    setFeedback(null);
    let result: ActionResult<PlayIntegrityKeyResult>;
    try {
      result = await call();
    } catch (error) {
      logger.error('[mobile-apps] Play Integrity key request failed', { action, error: error instanceof Error ? error.message : String(error) });
      result = { ok: false, status: 0, error: 'request failed' };
    }
    setBusy(null);
    if (!result.ok) {
      if (result.status !== 0 && result.status < 500) logger.warn('[mobile-apps] Play Integrity key change refused', { action, status: result.status, code: result.code });
      setFeedback({ kind: 'error', text: describe(result, action) });
      return null;
    }
    setFeedback({ kind: result.data.test && !result.data.test.ok ? 'failed' : 'ok', text: success(result.data) });
    router.refresh();
    return result.data;
  }

  async function save() {
    const issue = checkPlayIntegrityKey(value);
    setProblem(issue);
    if (issue) return;
    const typed = value;
    const out = await run('save', () => savePlayIntegrityKey(typed), (d) => (d.test?.ok ? t(k('saved')) : t(k('savedTestFailed'))));
    if (out) {
      setValue('');
      setFresh(out.test ? { ok: out.test.ok, code: out.test.code } : null);
      setEditing(false);
    }
  }

  function closeEditor() {
    setEditing(false);
    setValue('');
    setProblem(null);
    setFeedback(null);
  }

  async function retest() {
    const out = await run('test', testPlayIntegrityKey, (d) => (d.test?.ok ? t(k('tested')) : t(k('testedFailed'))));
    if (out) setFresh(out.test ? { ok: out.test.ok, code: out.test.code } : null);
  }

  async function readFile(file: File | undefined) {
    if (!file) return;
    if (file.size > PLAY_INTEGRITY_KEY_MAX_LENGTH) {
      setProblem('too_long');
      return;
    }
    try {
      const text = await file.text();
      setValue(text);
      setProblem(checkPlayIntegrityKey(text));
    } catch (error) {
      logger.warn('[mobile-apps] Could not read the chosen key file', { error: error instanceof Error ? error.name : 'error' });
      setProblem('file');
    }
  }

  /** The browser's file picker, opened from a picker made for this one choice (no hidden field on the page) */
  function chooseFile() {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = '.json,application/json';
    picker.addEventListener('change', () => void readFile(picker.files?.[0]), { once: true });
    picker.click();
  }

  const statusText =
    state === 'unset'
      ? t(k('status.unset'))
      : state === 'binding'
        ? t(k('status.binding'))
        : state === 'unreadable'
          ? t(k('status.unreadable'))
          : t(k(`status.${state}`), { email: '{email}' });
  const tone = state === 'set' || state === 'binding' ? 'text-success-fg' : state === 'unset' ? 'text-fg-muted' : 'text-danger-fg';
  const who: React.ReactNode = key.updatedByName || (key.updatedBy ? <UserName id={key.updatedBy} showEmail={false} /> : null);
  const problemText = problem ? t(k(`keyErrors.${problem}`)) : null;

  return (
    // A submit from the confirm dialog stops here: it is never the page's Save
    <div onSubmit={(e) => e.stopPropagation()}>
      <HelpCard help="mobile-apps.play-integrity-key" id={PLAY_INTEGRITY_KEY_ANCHOR} className={`${cardClass} scroll-mt-24`} aria-labelledby={`${ids}-title`} data-testid="play-integrity-key" data-state={state}>
        <h2 id={`${ids}-title`} className="text-lg font-semibold text-fg">{t(k('title'))}</h2>
        <p className="mt-1 max-w-3xl text-sm text-fg-muted">{t(k('intro'))}</p>

        <Tip as="p" help="mobile-apps.play-integrity-key-status" className="mt-4 inline-flex max-w-full items-center gap-2 rounded-full border border-border px-3 py-1 text-sm text-fg" data-testid="play-integrity-key-status-pill">
          <span aria-hidden="true" className={`text-base leading-none ${tone}`}>●</span>
          <span dir="auto" className="min-w-0" data-testid="play-integrity-key-status">
            {/* The email moves to its own line whole (never split at its hyphens), and breaks only when longer than the line */}
            {statusText.includes('{email}')
              ? fillNodes(statusText, { email: <bdi dir="ltr" className="inline-block max-w-full break-all">{key.clientEmail ?? '—'}</bdi> })
              : statusText}
          </span>
        </Tip>
        {keyProblem && state !== 'set' && state !== 'binding' && (
          <p className="mt-2 text-sm text-danger-fg" data-testid="play-integrity-key-needed">{t(k('neededToTurnOn'))}</p>
        )}

        {(key.updatedAt || test) && (
          <div data-help-exempt="who set the key and its last test, inside the Play Integrity key card" className="mt-3 space-y-1.5 rounded-md border border-border bg-surface-2 p-3 text-sm">
            {key.updatedAt && (
              <p className="text-fg-muted" data-testid="play-integrity-key-set-by">
                {who ? fillNodes(t(k('setBy'), { time: when(key.updatedAt) }), { name: who }) : t(k('setAt'), { time: when(key.updatedAt) })}
              </p>
            )}
            {test && (
              <div data-testid="play-integrity-key-test-result" data-ok={test.ok ? 'true' : 'false'} data-code={test.code}>
                {key.test && !fresh && <p className="text-xs text-fg-muted">{t(k('lastTest'), { time: when(key.test.at) })}</p>}
                <p className={`mt-0.5 flex items-start gap-1.5 ${test.ok ? 'text-success-fg' : 'text-danger-fg'}`}>
                  <span aria-hidden="true">{test.ok ? '✓' : '✕'}</span>
                  <span>{t(k(`tests.${test.code}`))}</span>
                </p>
              </div>
            )}
          </div>
        )}

        {canManage ? (
          <div data-setting="play-integrity-key.key" className="mt-4 flex flex-wrap gap-2">
              <button type="button" className={`${smallButtonClass} min-h-10`} disabled={busy !== null} aria-haspopup="dialog" onClick={() => { setFeedback(null); setEditing(true); }} data-testid="play-integrity-key-open">
                {t(key.set ? k('replace') : k('save'))}
              </button>
              <button type="button" className={`${smallButtonClass} min-h-10`} disabled={busy !== null || !key.set} onClick={() => void retest()} data-testid="play-integrity-key-test">
                {busy === 'test' ? t('content.working') : t(k('test'))}
              </button>
              <button type="button" className={`${dangerButtonClass} min-h-10`} disabled={busy !== null || !key.set} onClick={() => setConfirming(true)} data-testid="play-integrity-key-remove">
                {busy === 'remove' ? t('content.working') : t(k('remove'))}
              </button>
          </div>
        ) : (
          <p className="mt-4 text-sm text-fg-muted" data-testid="play-integrity-key-read-only">{t(k('readOnly'))}</p>
        )}

        <div aria-live="polite" className="mt-3 min-h-5" data-testid="play-integrity-key-feedback">
          {feedback?.kind === 'error' && !editing && (
            <p role="alert" className="rounded border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger-fg" data-testid="play-integrity-key-feedback-error"><RefText>{feedback.text}</RefText></p>
          )}
          {feedback?.kind === 'ok' && <p className="text-sm text-success-fg" data-testid="play-integrity-key-feedback-ok"><RefText>{feedback.text}</RefText></p>}
          {feedback?.kind === 'failed' && <p className="text-sm text-danger-fg" data-testid="play-integrity-key-feedback-failed"><RefText>{feedback.text}</RefText></p>}
        </div>
      </HelpCard>
      {editing &&
        createPortal(
          <EditorDialog title={t(k('title'))} testId="play-integrity-key" onClose={closeEditor}>
            <div className="space-y-4">
            <div>
              <div className="flex items-center">
                <label htmlFor={`${ids}-key`} className="text-sm font-medium text-fg">{t(k('keyLabel'))}</label>
                <HelpTip id="mobile.android.playIntegrityKey" />
              </div>
              <SecretTextarea
                id={`${ids}-key`}
                data-help="mobile.android.playIntegrityKey"
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="off"
                // JSON is left to right; the empty field keeps the page's direction so an Arabic placeholder reads right
                dir={value ? 'ltr' : undefined}
                rows={4}
                value={value}
                placeholder={t(k('keyPlaceholder'))}
                onChange={(e) => {
                  setValue(e.target.value);
                  if (problem) setProblem(null);
                }}
                aria-invalid={problem ? true : undefined}
                aria-describedby={`${ids}-help${problem ? ` ${ids}-error` : ''}`}
                // Typed characters are hidden as dots where the browser can: a private key is on screen otherwise
                className={`${fieldClass} mt-1 block w-full max-w-xl font-mono text-xs placeholder:font-sans placeholder:text-sm [-webkit-text-security:disc] ${problem ? 'border-danger-border' : ''}`}
                data-testid="play-integrity-key-input"
              />
              <span id={`${ids}-help`} className="mt-1 block max-w-xl text-xs text-fg-muted">{t(key.set ? k('keyHelp') : k('keyHelpFirst'))}</span>
              {problemText && (
                <span id={`${ids}-error`} className="mt-1 block text-xs text-danger-fg" data-testid="play-integrity-key-error">{problemText}</span>
              )}
            </div>
            {feedback?.kind === 'error' && (
              <p role="alert" className="rounded border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger-fg" data-testid="play-integrity-key-feedback-error"><RefText>{feedback.text}</RefText></p>
            )}
            <div className="flex flex-wrap gap-2">
              <button type="button" className={`${smallButtonClass} min-h-10`} disabled={busy !== null} onClick={chooseFile} data-testid="play-integrity-key-choose">
                {t(k('chooseFile'))}
              </button>
              <button
                type="button"
                className="inline-flex min-h-10 items-center justify-center rounded bg-accent px-4 py-2 text-sm font-medium text-on-accent transition-colors hover:bg-accent-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 aun-disabled-primary"
                disabled={busy !== null || value.trim() === ''}
                onClick={() => void save()}
                data-testid="play-integrity-key-save"
              >
                {busy === 'save' ? t('content.working') : t(key.set ? k('replace') : k('save'))}
              </button>
            </div>
            </div>
          </EditorDialog>,
          document.body,
        )}
      {confirming &&
        createPortal(
          <ConfirmDialog
            open
            title={t(k('removeTitle'))}
            body={t(key.source === 'admin' ? k('removeBody') : k('removeBodyUnreadable'))}
            confirmLabel={t(k('remove'))}
            danger
            testId="play-integrity-key-remove"
            onCancel={() => setConfirming(false)}
            onConfirm={async () => {
              setConfirming(false);
              const out = await run('remove', removePlayIntegrityKey, () => t(k('removed')));
              if (out) setFresh(null);
            }}
          />,
          document.body,
        )}
    </div>
  );
}
