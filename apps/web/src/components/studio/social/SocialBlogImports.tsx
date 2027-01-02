'use client';

/**
 * Studio → Social → Blog & RSS imports: channel owners connect their own blog's RSS/Atom feed to
 * import new posts into the channel's community posts, either as a summary with a link card or as
 * a full article post.
 */
import { useState } from 'react';
import {
  IMPORT_RSS_MODES,
  IMPORT_SOURCE_SCHEDULES,
  MAX_RSS_SOURCES_PER_CHANNEL,
  type ImportRssMode,
  type ImportSourceSchedule,
  type StudioImportSourceView,
} from '@al-ummah/shared-types';
import { PageSave } from '@/components/common/PageSave';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ThemedSelectField } from '@/components/ui/ThemedSelectField';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useLanguage } from '@/hooks/useLanguage';
import { socialClient } from '@/lib/studio/social-client';
import { RelativeDate } from '@/components/RelativeDate';
import { metaSeparator } from '@/lib/i18n/meta-separator';
import { Notice, Pill, Section, fill } from './shared';

interface Props {
  channelId: string;
  locale: 'en' | 'ar';
  sources: StudioImportSourceView[];
  limit?: number;
  onSources: (sources: StudioImportSourceView[]) => void;
}

export function SocialBlogImports({ channelId, locale, sources, limit = MAX_RSS_SOURCES_PER_CHANNEL, onSources }: Props) {
  const { t } = useLanguage();
  const s = t.studio.social;
  const b = s.blogImports;
  const [adding, setAdding] = useState(false);
  const [address, setAddress] = useState('');
  const [label, setLabel] = useState('');
  const [importMode, setImportMode] = useState<ImportRssMode>('summary_link');
  const [schedule, setSchedule] = useState<ImportSourceSchedule>('daily');
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const { confirm, dialog } = useConfirm();

  const errorText = (code: string) => (b.errors as Record<string, string>)[code] ?? (s.errors as Record<string, string>)[code] ?? s.errors.generic;

  async function create(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = address.trim();
    if (!trimmed || !/^https?:\/\//i.test(trimmed)) return setFieldError(errorText('invalid_address'));
    setFieldError(null);
    setBusy('create');
    const r = await socialClient.createRssSource(channelId, {
      address: trimmed,
      ...(label.trim() ? { label: label.trim() } : {}),
      schedule,
      importMode,
    });
    setBusy(null);
    if (!r.ok) return setFieldError(errorText(r.code));
    onSources([r.data.source, ...sources]);
    setAdding(false);
    setAddress('');
    setLabel('');
    setImportMode('summary_link');
    setSchedule('daily');
    setMessage({ tone: 'ok', text: b.saved });
  }

  async function update(source: StudioImportSourceView, patch: { schedule?: ImportSourceSchedule; importMode?: ImportRssMode; enabled?: boolean }) {
    setBusy(source.id);
    setMessage(null);
    const r = await socialClient.updateRssSource(channelId, source.id, patch);
    setBusy(null);
    if (!r.ok) return setMessage({ tone: 'error', text: errorText(r.code) });
    onSources(sources.map((x) => (x.id === source.id ? r.data.source : x)));
    setMessage({ tone: 'ok', text: b.saved });
  }

  async function syncNow(source: StudioImportSourceView) {
    setBusy(source.id);
    setMessage(null);
    const r = await socialClient.syncRssSource(channelId, source.id);
    setBusy(null);
    setMessage(r.ok ? { tone: 'ok', text: b.syncQueued } : { tone: 'error', text: errorText(r.code) });
  }

  async function remove(source: StudioImportSourceView) {
    if (
      !(await confirm({
        title: b.removeConfirmTitle,
        description: fill(b.removeConfirmBody, { url: source.address }),
        confirmLabel: b.remove,
        cancelLabel: s.accounts.cancel,
        testId: 'social-blog-import-remove',
      }))
    ) {
      return;
    }
    setBusy(source.id);
    setMessage(null);
    const r = await socialClient.deleteRssSource(channelId, source.id);
    setBusy(null);
    if (!r.ok) return setMessage({ tone: 'error', text: errorText(r.code) });
    onSources(sources.filter((x) => x.id !== source.id));
  }

  const toneOf = (source: StudioImportSourceView) => (!source.enabled ? 'muted' : source.lastError ? 'error' : 'ok');
  const statusOf = (source: StudioImportSourceView) => (!source.enabled ? b.paused : source.lastError ? b.error : b.active);

  return (
    <Section
      id="social-blog-imports"
      title={b.heading}
      intro={b.intro}
      testId="social-blog-imports"
      action={
        sources.length < limit ? (
          <Button type="button" variant="secondary" className="min-h-11" onClick={() => setAdding(true)} data-testid="social-blog-import-add">
            {b.add}
          </Button>
        ) : null
      }
    >
      {dialog}
      <Dialog open={adding} onOpenChange={(open) => { setAdding(open); setFieldError(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{b.add}</DialogTitle>
          </DialogHeader>
          <form onSubmit={create} className="space-y-4" data-testid="social-blog-import-form" noValidate>
            <div className="space-y-1">
              <Label htmlFor="social-blog-url">{b.url}</Label>
              <Input
                id="social-blog-url"
                type="url"
                dir="ltr"
                inputMode="url"
                autoComplete="off"
                placeholder="https://example.org/feed.xml"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                aria-describedby="social-blog-url-hint"
                aria-invalid={!!fieldError}
              />
              <p id="social-blog-url-hint" className="text-xs text-[var(--fanous-color-text-secondary)]">
                {b.urlHint}
              </p>
            </div>

            <div className="space-y-1">
              <Label htmlFor="social-blog-label">{b.label}</Label>
              <Input
                id="social-blog-label"
                type="text"
                maxLength={120}
                placeholder={b.labelPlaceholder}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="social-blog-mode">{b.importMode}</Label>
              <ThemedSelectField
                id="social-blog-mode"
                value={importMode}
                onChange={(e) => setImportMode(e.target.value as ImportRssMode)}
                data-testid="social-blog-import-mode"
              >
                {IMPORT_RSS_MODES.map((m) => (
                  <option key={m} value={m}>
                    {b.modes[m]}
                  </option>
                ))}
              </ThemedSelectField>
              <p className="text-xs text-[var(--fanous-color-text-secondary)]">{b.importModeHint}</p>
            </div>

            <div className="space-y-1">
              <Label htmlFor="social-blog-schedule">{b.schedule}</Label>
              <ThemedSelectField
                id="social-blog-schedule"
                value={schedule}
                onChange={(e) => setSchedule(e.target.value as ImportSourceSchedule)}
                data-testid="social-blog-import-schedule"
              >
                {IMPORT_SOURCE_SCHEDULES.map((sc) => (
                  <option key={sc} value={sc}>
                    {b.schedules[sc]}
                  </option>
                ))}
              </ThemedSelectField>
            </div>

            {fieldError ? (
              <p role="alert" className="text-sm text-[var(--fanous-color-error-text)]" data-testid="social-blog-import-error">
                {fieldError}
              </p>
            ) : null}

            <PageSave className="justify-end">
              <Button type="button" variant="ghost" className="min-h-11" onClick={() => { setAdding(false); setFieldError(null); }}>
                {s.accounts.cancel}
              </Button>
              <Button type="submit" className="min-h-11" disabled={busy === 'create'} data-testid="social-blog-import-create">
                {b.create}
              </Button>
            </PageSave>
          </form>
        </DialogContent>
      </Dialog>

      {message ? (
        <div className="mb-4">
          <Notice tone={message.tone}>{message.text}</Notice>
        </div>
      ) : null}

      {sources.length === 0 ? (
        <p className="text-sm text-[var(--fanous-color-text-secondary)]">{b.none}</p>
      ) : (
        <ul className="space-y-3">
          {sources.map((source) => {
            const posted = source.counts?.posted ?? 0;
            const currentMode: ImportRssMode = source.importMode === 'full_post' ? 'full_post' : 'summary_link';
            const disabled = busy === source.id;
            return (
              <li
                key={source.id}
                className="space-y-3 rounded-lg border border-border bg-[var(--fanous-color-surface)] p-4"
                data-testid={`social-blog-source-${source.id}`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-medium break-words">{source.label}</p>
                      <Pill tone={toneOf(source)}>{statusOf(source)}</Pill>
                    </div>
                    <p className="truncate font-mono text-xs text-[var(--fanous-color-text-secondary)]" dir="ltr" title={source.address}>
                      {source.address}
                    </p>
                    <p className="mt-1 text-xs text-[var(--fanous-color-text-secondary)]">
                      {source.lastSyncAt ? (
                        <>
                          {b.lastSynced}{' '}
                          <RelativeDate value={source.lastSyncAt} lang={locale} />
                        </>
                      ) : (
                        b.neverSynced
                      )}
                      {posted > 0 ? `${metaSeparator(locale, '·')}${fill(b.importedCount, { count: posted }, locale)}` : ''}
                    </p>
                  </div>
                </div>

                {source.lastError ? (
                  <p className="text-xs text-[var(--fanous-color-error-text)] break-words" dir="ltr">
                    {source.lastError}
                  </p>
                ) : null}

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor={`blog-mode-${source.id}`} className="text-xs">
                      {b.importMode}
                    </Label>
                    <ThemedSelectField
                      id={`blog-mode-${source.id}`}
                      value={currentMode}
                      disabled={disabled || !source.enabled}
                      onChange={(e) => void update(source, { importMode: e.target.value as ImportRssMode })}
                      data-testid={`social-blog-mode-${source.id}`}
                    >
                      {IMPORT_RSS_MODES.map((m) => (
                        <option key={m} value={m}>
                          {b.modes[m]}
                        </option>
                      ))}
                    </ThemedSelectField>
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`blog-schedule-${source.id}`} className="text-xs">
                      {b.schedule}
                    </Label>
                    <ThemedSelectField
                      id={`blog-schedule-${source.id}`}
                      value={source.schedule}
                      disabled={disabled || !source.enabled}
                      onChange={(e) => void update(source, { schedule: e.target.value as ImportSourceSchedule })}
                      data-testid={`social-blog-schedule-${source.id}`}
                    >
                      {IMPORT_SOURCE_SCHEDULES.map((sc) => (
                        <option key={sc} value={sc}>
                          {b.schedules[sc]}
                        </option>
                      ))}
                    </ThemedSelectField>
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  {source.enabled ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="min-h-10"
                      disabled={disabled}
                      onClick={() => void syncNow(source)}
                      data-testid={`social-blog-sync-${source.id}`}
                    >
                      {b.syncNow}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-10"
                    disabled={disabled}
                    onClick={() => void update(source, { enabled: !source.enabled })}
                    data-testid={`social-blog-toggle-${source.id}`}
                  >
                    {source.enabled ? b.pause : b.resume}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-10 text-[var(--fanous-color-error-text)]"
                    disabled={disabled}
                    onClick={() => void remove(source)}
                    data-testid={`social-blog-remove-${source.id}`}
                  >
                    {b.remove}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {sources.length >= limit ? (
        <p className="mt-3 text-xs text-[var(--fanous-color-text-secondary)]">{fill(b.limit, { count: limit }, locale)}</p>
      ) : null}
    </Section>
  );
}
