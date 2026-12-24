'use client';

/**
 * The encoder's part of the Go live page: numbered steps, then what is copied into OBS. Over RTMP OBS sends the stream
 * with Start Streaming; over HTTPS it does so with Start Recording, with values that its Recording page asks for.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { formatNumber, type LiveIngest } from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { useLanguage } from '@/hooks/useLanguage';
import { obsRecording, type ObsRecording } from '@/lib/live/obs-recording';
import { logger } from '@/lib/logger-client';

export const COPIED_MS = 3_000;
const OBS_FIXED = ['type', 'outputType', 'container', 'keyframes', 'video', 'audio'] as const satisfies ReadonlyArray<keyof ObsRecording>;
const OBS_COPIED = ['url', 'muxer', 'videoSettings'] as const satisfies ReadonlyArray<keyof ObsRecording>;
const BOX = 'rounded-md border border-input font-mono text-foreground';

/** Text with the stream key hidden (copying still copies the real one). */
export function maskKey(text: string, key: string): string {
  return key ? text.split(key).join('•'.repeat(12)) : text;
}

export function EncoderSettings({ ingest }: { ingest: LiveIngest }) {
  const { t, lang } = useLanguage();
  const text = t.studio.live.goLive;
  const ids = useId();
  const [revealed, setRevealed] = useState(false);
  const [said, setSaid] = useState('');
  const shown = (value: string) => (revealed ? value : maskKey(value, ingest.streamKey));
  const https = ingest.protocol === 'https-hls';
  const steps = {
    rtmp: [text.steps.rtmp, text.steps.keyframes, text.steps.goLive, text.steps.stream],
    'https-hls': [text.steps['https-hls'], text.steps.goLive, text.steps.record],
    srt: [text.steps.srt, text.steps.goLive, text.steps.encoder],
  }[ingest.protocol];
  const obs = https ? obsRecording(ingest) : null;
  const copy = (label: string, value: string, name: string) => <CopyButton label={label} value={value} onAnswer={setSaid} testId={`studio-golive-copy-${name}`} />;
  const reveal = (
    <Button variant="outline" className="min-h-11" onClick={() => setRevealed((r) => !r)} aria-pressed={revealed} data-testid="studio-golive-reveal">{revealed ? text.hide : text.reveal}</Button>
  );
  return (
    <section aria-labelledby={`${ids}-encoder`} className="mb-6 rounded-lg border border-border bg-card p-4" data-testid="studio-golive-encoder" data-protocol={ingest.protocol}>
      <h2 id={`${ids}-encoder`} className="mb-2 text-base font-semibold text-foreground">{text.encoder}</h2>
      <ol className="mb-4 grid list-none gap-2 text-sm text-foreground" data-testid="studio-golive-steps">
        {steps.map((step, i) => (
          <li key={step} className="flex gap-2">
            <span className="shrink-0 font-semibold">{formatNumber(lang, i + 1)}.</span>
            <span>{step}</span>
          </li>
        ))}
      </ol>

      <Field id={`${ids}-server`} label={text.server} testId="studio-golive-server">
        <input id={`${ids}-server`} readOnly value={ingest.url} dir="ltr" className={`min-h-11 w-full min-w-0 flex-1 bg-transparent px-3 text-sm ${BOX}`} data-testid="studio-golive-server" />
        {copy(text.server, ingest.url, 'server')}
      </Field>
      <Field id={`${ids}-key`} label={text.streamKey} testId="studio-golive-key">
        <input
          id={`${ids}-key`}
          readOnly
          type={revealed ? 'text' : 'password'}
          value={ingest.streamKey}
          dir="ltr"
          autoComplete="off"
          className={`min-h-11 w-full min-w-0 flex-1 bg-transparent px-3 text-sm ${BOX}`}
          data-testid="studio-golive-key"
        />
        {reveal}
        {copy(text.streamKey, ingest.streamKey, 'key')}
      </Field>
      <p className="mb-4 text-xs text-muted-foreground">{text.keyWarning}</p>

      {obs && (
        <div className="mb-4 border-t border-border pt-4" data-testid="studio-golive-obs">
          <h3 className="mb-3 text-sm font-semibold text-foreground">{text.obs.title}</h3>
          <dl className="mb-3 grid gap-x-6 gap-y-3 sm:grid-cols-2">
            {OBS_FIXED.map((name) => (
              <div key={name}>
                <dt className="text-sm text-muted-foreground">{text.obs[name]}</dt>
                <dd className="font-mono text-sm text-foreground"><bdi dir="ltr">{obs[name]}</bdi></dd>
              </div>
            ))}
          </dl>
          {OBS_COPIED.map((name) => (
            <Command key={name} label={text.obs[name]} value={shown(obs[name])} testId={`studio-golive-obs-${name}`}>{copy(text.obs[name], obs[name], `obs-${name}`)}</Command>
          ))}
        </div>
      )}

      <div className="border-t border-border pt-4">
        <Command label={text.ffmpeg} help={text.ffmpegHelp} value={shown(ingest.ffmpegExample)} testId="studio-golive-ffmpeg">{copy(text.ffmpeg, ingest.ffmpegExample, 'ffmpeg')}</Command>
      </div>
      <p role="status" aria-live="polite" className="sr-only" data-testid="studio-golive-copied">{said}</p>
    </section>
  );
}

/** Says on itself whether the text reached the clipboard: browsers refuse it without a permission or on an insecure page. */
function CopyButton({ label, value, onAnswer, testId }: { label: string; value: string; onAnswer: (said: string) => void; testId: string }) {
  const { t } = useLanguage();
  const text = t.studio.live.goLive;
  const [answer, setAnswer] = useState<'copied' | 'copyRefused' | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    let next: 'copied' | 'copyRefused' = 'copied';
    try {
      await navigator.clipboard.writeText(value);
    } catch (error) {
      logger.warn('[StudioGoLive] Copy failed', { error });
      next = 'copyRefused';
    }
    setAnswer(next);
    onAnswer(`${label}: ${text[next]}`);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setAnswer(null), COPIED_MS);
  };
  return (
    <Button variant="outline" className="min-h-11" onClick={() => void copy()} aria-label={`${text[answer ?? 'copy']}: ${label}`} data-testid={testId} data-answer={answer ?? ''}>
      {text[answer ?? 'copy']}
    </Button>
  );
}

function Command({ label, help, value, testId, children }: { label: string; help?: string; value: string; testId: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <div className="mb-3 grid gap-1">
      <span id={id} className="text-sm font-medium text-foreground">{label}</span>
      {help && <p className="text-sm text-muted-foreground">{help}</p>}
      <pre aria-labelledby={id} dir="ltr" className={`max-h-48 overflow-auto whitespace-pre-wrap break-all p-3 text-xs ${BOX}`} data-testid={testId}>{value}</pre>
      <div>{children}</div>
    </div>
  );
}

function Field({ id, label, testId, children }: { id: string; label: string; testId: string; children: React.ReactNode }) {
  return (
    <div className="mb-3 grid gap-1" data-testid={`${testId}-field`}>
      <label htmlFor={id} className="text-sm font-medium text-foreground">{label}</label>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}
