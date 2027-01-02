/**
 * The Needs action words in the reader's language (#2198). Reporters store English: a title per kind
 * ("R2 transcode failed (Bunny unaffected)"), a free-text reason and the latest Retry's result. Known
 * titles read from the messages (`needsActionCopy.titles`, whose English is the stored title itself),
 * templated ones through their pattern; reasons with a code or a known shape read as one line (the
 * transcode ones through lib/media/transcode-reason, as on the Delivery page), and the stored text
 * stays behind Details. Only an unknown title is shown as it was stored.
 */
import { formatPercent, parseAllowanceAlertMessage, parseAllowanceAlertTitle, readPictureTrouble, STATUS_COMPONENTS, transcodeErrorReason } from '@al-ummah/shared-types';
import { dictionaries } from '@/i18n/dictionaries';
import type { Locale } from '@/i18n/config';
import type { MessageKey, Messages, Translator } from '@/i18n/translate';
import { REASON_LABEL } from '@/lib/media/transcode-reason';
import { usage } from '../costs/meter-usage';
import { opsFormats } from '../operations/model';
import { localizedQafError } from './ui';

type TitleSlug = keyof Messages['needsActionCopy']['titles'];

const titleKey = (slug: TitleSlug) => `needsActionCopy.titles.${slug}` as MessageKey;

/** Stored titles keep the straight apostrophe; the messages use ’ (typographic-quotes test). */
const typographic = (text: string) => text.replace(/'/g, '’');

/** The stored English title → its message: the English messages are the stored titles. */
let exact: Map<string, TitleSlug> | undefined; // tenant-safe: the app's own texts, the same for every brand
const exactTitles = () => (exact ??= new Map(Object.entries(dictionaries.en.needsActionCopy.titles).map(([slug, text]) => [text, slug as TitleSlug])));

/** cost-monitor's metric words (thresholds.ts METRIC_TITLE) → their message, with its percentile. */
const METRICS: Record<string, { key: string; p?: number }> = {
  'error rate': { key: 'error_rate' },
  'CPU p99': { key: 'cpu_p99', p: 99 },
  'query latency p99': { key: 'latency_p99', p: 99 },
  'queue backlog': { key: 'backlog_max' },
  'dead-lettered messages': { key: 'dlq_backlog' },
  'D1 database size': { key: 'storage_pct' },
  'D1 database busy': { key: 'busy_pct' },
  'D1 storage on the account': { key: 'account_storage_pct' },
};

/** Titles with a value in them; the ones whose value is a code name (a queue type, a job kind) drop it: the stored title is under Details. */
const PATTERNS: { re: RegExp; text: (t: Translator, m: RegExpMatchArray, locale: Locale) => string | null }[] = [
  {
    re: /^Status: (.+) (is down|has a partial outage)$/,
    text: (t, m, locale) => {
      const component = STATUS_COMPONENTS.find((c) => c.en === m[1]);
      if (!component) return null;
      return t(m[2] === 'is down' ? 'needsActionCopy.patterns.statusDown' : 'needsActionCopy.patterns.statusPartial', { component: locale === 'ar' ? component.ar : component.en });
    },
  },
  {
    re: /^Free allowance /,
    text: (t, m, locale) => {
      const alert = parseAllowanceAlertTitle(m.input ?? '');
      if (!alert) return null;
      const meter = t(`costs.cloudflare.meters.${alert.meter}`);
      return alert.share === null ? t('needsActionCopy.patterns.allowanceProjected', { meter }) : t('needsActionCopy.patterns.allowanceUsed', { percent: formatPercent(locale, alert.share), meter });
    },
  },
  { re: /^Queue message dead-lettered \((.+)\)$/, text: (t, m) => t(titleKey(m[1] === 'AdminJob' ? 'adminJobDlq' : 'queueDlq')) },
  { re: /^Quran text deleted: not synced with Quran Foundation for (\d+) days$/, text: (t, m) => t('needsActionCopy.patterns.quranDeleted', { days: Number(m[1]) }) },
  { re: /^Capacity: D1 database reaches (\d+)% of its size limit soon$/, text: (t, m) => t('needsActionCopy.patterns.d1SizeSoon', { percent: Number(m[1]) }) },
  { re: /^Quran text not synced with Quran Foundation for (\d+) days$/, text: (t, m) => t('needsActionCopy.patterns.quranNotSynced', { days: Number(m[1]) }) },
  { re: /^Social post to (.+) failed$/, text: (t, m) => (m[1] === 'a network' ? t('needsActionCopy.patterns.socialPostAny') : t('needsActionCopy.patterns.socialPost', { network: m[1]! })) },
  // admin-api lib/ads/reports.ts AD_ALERT_TITLES
  { re: /^(\d+) reports about the same ad$/, text: (t, m) => t('needsActionCopy.patterns.adReports', { count: Number(m[1]) }) },
  { re: /^Account event failed \((.+)\)$/, text: (t) => t('needsActionCopy.patterns.accountEvent') },
  { re: /^Admin job failed: (.+)$/, text: (t) => t('needsActionCopy.patterns.adminJob') },
  { re: /^YouTube import step failed \((.+)\)$/, text: (t) => t('needsActionCopy.patterns.youtubeStep') },
  { re: /^R2 transcode was stuck (.+) \(re-queued automatically\)$/, text: (t) => t('needsActionCopy.patterns.r2Stuck') },
  { re: /^(Bunny Stream|Cloudflare R2) is failing$/, text: (t, m) => t('needsActionCopy.patterns.providerFailing', { provider: m[1]! }) },
  {
    re: /^(Capacity|Ops): (.+) over threshold$/,
    text: (t, m) => {
      const metric = Object.hasOwn(METRICS, m[2]!) ? METRICS[m[2]!]! : null;
      if (!metric) return null;
      const words = t(`needsActionCopy.metrics.${metric.key}` as MessageKey, metric.p ? { p: metric.p } : undefined);
      return t(m[1] === 'Capacity' ? 'needsActionCopy.patterns.capacity' : 'needsActionCopy.patterns.ops', { metric: words });
    },
  },
];

/** A Needs action title (or any error group's) in the reader's language; an unknown one as stored. */
export function needsActionTitle(t: Translator, locale: Locale, title: string): string {
  const slug = exactTitles().get(typographic(title));
  if (slug) return t(titleKey(slug));
  for (const p of PATTERNS) {
    const m = title.match(p.re);
    const text = m && p.text(t, m, locale);
    if (text) return text;
  }
  return localizedQafError(t, title);
}

const SOURCES = ['queue', 'dlq', 'processing', 'email', 'ai', 'admin-job', 'ops', 'scheduler', 'upload', 'status', 'other'] as const;

/**
 * One line for why it failed, in the reader's language, and the stored text for Details (null when
 * the line says all of it). Transcode failures read as on the Delivery page; caption, timeout,
 * not-found, rate-limit and status-code failures by their shape; anything else by its source.
 */
export function needsActionReason(t: Translator, locale: Locale, item: { source: string; title: string; reason: string | null }): { text: string; raw: string | null } {
  const raw = item.reason?.trim() || null;
  if (!raw) return { text: t('errorsPage.causeNoReason'), raw: null };
  const qaf = localizedQafError(t, raw);
  if (qaf !== raw) return { text: qaf, raw: null };
  const allowance = parseAllowanceAlertMessage(raw);
  if (allowance) {
    const f = opsFormats(locale);
    const facts = { used: usage({ key: allowance.meter }, allowance.used, t, f), included: usage({ key: allowance.meter }, allowance.included, t, f), day: f.day(allowance.period) };
    return { text: allowance.projectedCost === null ? t('needsActionCopy.reasons.allowanceEarly', facts) : t('needsActionCopy.reasons.allowance', { ...facts, cost: f.usd(allowance.projectedCost) }), raw };
  }
  const blur = picturesReason(t, raw);
  if (blur) return { text: blur, raw };
  const transcode = item.source === 'processing' || /transcode|re-encode|Video processing failed/i.test(item.title);
  if (transcode) {
    const code = transcodeErrorReason(raw);
    if (code && code !== 'unknown') return { text: t(REASON_LABEL[code]), raw };
  }
  const shape = reasonShape(raw);
  if (shape) return { text: t(`needsActionCopy.reasons.${shape.key}` as MessageKey, shape.params), raw };
  const source = (SOURCES as readonly string[]).includes(item.source) ? item.source : 'other';
  return { text: t(`needsActionCopy.reasons.source.${source}` as MessageKey), raw };
}

/** What api-videos says once a day about blurring women in uploaded pictures (shared-types picture-trouble.ts): whole sentences, which say what to do. */
function picturesReason(t: Translator, raw: string): string | null {
  const told = readPictureTrouble(raw);
  if (!told) return null;
  const { failed, stuck, undone, grey, waiting, stopped } = told;
  return [
    ...(failed ? [t('needsActionCopy.reasons.picturesFailed', { failed })] : []),
    ...(stuck ? [t('needsActionCopy.reasons.picturesStuck', { stuck })] : []),
    ...(undone ? [t('needsActionCopy.reasons.picturesUndone', { undone })] : []),
    ...(grey ? [t('needsActionCopy.reasons.picturesGrey', { grey })] : []),
    ...(waiting?.deleted ? [t('needsActionCopy.reasons.picturesWaiting', { waiting: waiting.count, found: waiting.found, deleted: waiting.deleted })] : []),
    ...(waiting && !waiting.deleted ? [t('needsActionCopy.reasons.picturesWaitingStopped', { waiting: waiting.count, found: waiting.found })] : []),
    ...(stopped ? [t('needsActionCopy.reasons.picturesStopped')] : []),
  ].join(' ');
}

function reasonShape(raw: string): { key: string; params?: Record<string, number> } | null {
  if (/^Audio extraction failed/i.test(raw)) return { key: 'audio' };
  if (/no speech/i.test(raw)) return { key: 'noSpeech' };
  if (/transcri(be|ption)/i.test(raw)) return { key: 'transcription' };
  if (/translat/i.test(raw)) return { key: 'translation' };
  if (/budget/i.test(raw)) return { key: 'budget' };
  if (/\b429\b|rate.?limit|too many requests/i.test(raw)) return { key: 'rateLimited' };
  if (/timed? ?out|timeout|deadline exceeded/i.test(raw)) return { key: 'timeout' };
  if (/\b404\b|not found|no longer exists|was deleted/i.test(raw)) return { key: 'notFound' };
  if (/dead-letter queue after/i.test(raw)) return { key: 'deadLettered' };
  const status = raw.match(/(?:^|[\s:(])([45]\d\d)(?=$|[\s:).,])/);
  if (status) return { key: 'httpStatus', params: { status: Number(status[1]) } };
  return null;
}

type ResultClass =
  | 'queued' | 'queuedRetryAll' | 'done' | 'couldNotQueue' | 'retryAllDidNotFinish' | 'retryDidNotFinish' | 'skippedChildSafety'
  | 'skippedPermission' | 'nothingToRetry' | 'stillFailing' | 'notFound' | 'nothingToSend' | 'gone' | 'cannotRetry' | 'other';

/** Which kind of result a stored Retry result is (the stored words stay in History). */
export function retryResultClass(result: string): ResultClass {
  const r = result.trim();
  if (r === 'Queued by Retry all') return 'queuedRetryAll';
  if (/^(Queued again|Transcode queued|Queued \d+ again)/.test(r)) return 'queued';
  if (/^Could not queue/.test(r)) return 'couldNotQueue';
  if (/^Retry all did not finish/.test(r)) return 'retryAllDidNotFinish';
  if (/^Retry did not finish/.test(r)) return 'retryDidNotFinish';
  if (/^Skipped by Retry all: child safety/.test(r)) return 'skippedChildSafety';
  if (/^Skipped by Retry all:|^Nothing you may retry|only for an admin|needs a permission/.test(r)) return 'skippedPermission';
  if (/^Nothing left to retry|no longer failed/.test(r)) return 'nothingToRetry';
  if (/: not found$|not found$/.test(r)) return 'notFound';
  if (/^Nothing (left )?to (re)?(send|deliver)/.test(r)) return 'nothingToSend';
  if (/no longer exists|was deleted|already purged|was restored|confirmed or removed/.test(r)) return 'gone';
  if (/^(Not a |Unknown retry handler|Service \S+ is not bound|Retry to \S+ is not allowed)|has no retry action|is not bound here|not due for its purge/.test(r)) return 'cannotRetry';
  if (/^Still failing|^Retry failed|^Not erased|failed again/i.test(r)) return 'stillFailing';
  const service = r.match(/^\S+ \/\S*: (\d{3})\b/);
  if (service) return Number(service[1]) < 400 ? 'done' : 'stillFailing';
  if (/^(Art built|The art was already built|Videos data erased|Nothing left on the videos side|Replayed)/.test(r)) return 'done';
  return 'other';
}

/** The latest Retry's result as one line in the reader's language. */
export function retryResultText(t: Translator, result: string): string {
  return t(`needsActionCopy.results.${retryResultClass(result)}` as MessageKey);
}
