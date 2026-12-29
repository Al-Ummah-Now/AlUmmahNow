/** Pure helpers of the Uploads page (unit tested in test/media-uploads.test.ts). */
import { formatBytes, formatPercent, type AdminUploadRow, type AdminUploadState, type AdminUploadStopReason } from '@al-ummah/shared-types';
import type { ChipTone } from '@/components/content/parts';
import type { Locale } from '@/i18n/config';
import type { MessageKey, Translator } from '@/i18n/translate';

export const STATE_LABEL: Record<AdminUploadState, MessageKey> = {
  uploading: 'mediaUploads.states.uploading',
  waiting: 'mediaUploads.states.waiting',
  stopped: 'mediaUploads.states.stopped',
  uploaded: 'mediaUploads.states.uploaded',
};

export const STATE_TONE: Record<AdminUploadState, ChipTone> = { uploading: 'info', waiting: 'neutral', stopped: 'bad', uploaded: 'good' };

/** The sentences the creator reads on the website (test/media-uploads.test.ts compares them). */
export const REASON_TEXT: Record<AdminUploadStopReason, MessageKey> = {
  deleted: 'mediaUploads.reasons.deleted',
  account: 'mediaUploads.reasons.account',
  upload_stopped: 'mediaUploads.reasons.upload_stopped',
  needs_reupload: 'mediaUploads.reasons.needs_reupload',
  encode_failed: 'mediaUploads.reasons.encode_failed',
  source_changed: 'mediaUploads.reasons.source_changed',
  audio_only: 'mediaUploads.reasons.audio_only',
  half_written: 'mediaUploads.reasons.half_written',
  unreadable: 'mediaUploads.reasons.unreadable',
  colour_unsupported: 'mediaUploads.reasons.colour_unsupported',
  too_long: 'mediaUploads.reasons.too_long',
};

/** "42%", and never 100% while bytes are missing. */
export function arrivedPercent(row: Pick<AdminUploadRow, 'stored' | 'fileSize'>, locale: Locale): string {
  const ratio = row.fileSize > 0 ? Math.min(row.stored / row.fileSize, 1) : 0;
  return formatPercent(locale, ratio < 1 ? Math.floor(ratio * 100) / 100 : 1, { maximumFractionDigits: 0 });
}

export const speedText = (t: Translator, locale: Locale, bytesPerSecond: number | null): string | null =>
  bytesPerSecond === null ? null : t('mediaUploads.perSecond', { size: formatBytes(locale, bytesPerSecond) });

/** A speed says something only while bytes come, or of an upload that is complete. */
export const shownSpeed = (row: Pick<AdminUploadRow, 'state' | 'speed'>): number | null => (row.state === 'uploading' || row.state === 'uploaded' ? row.speed : null);

const SYSTEMS: Record<string, string> = { ios: 'iPhone', ipados: 'iPad', macos: 'Mac', android: 'Android', windows: 'Windows', linux: 'Linux' };
/** Every app of ours that sends files, by what it calls itself (X-AUN-Client; the import tool: its User-Agent). */
const APPS: [RegExp, MessageKey][] = [
  [/^aun-studio$/, 'appConfig.appNames.studio'],
  [/^aun-admin$/, 'appConfig.appNames.admin'],
  [/^aun-(viewer|apple|desktop|ios|android)$/, 'appConfig.appNames.viewer'],
  [/tools$/i, 'appConfig.appNames.tools'],
  // Our shared library, in an app that did not say which one it is
  [/^aun-core$/, 'mediaUploads.colApp'],
];
const BROWSER = /^(Edge|Samsung Internet|Opera|Firefox|Chrome|Safari|Headless .+)$/;

/** The app by the name people know. `full` also names the browser of the website. */
export function appText(t: Translator, row: Pick<AdminUploadRow, 'app' | 'appVersion'>): { name: string; version: string | null; full: string } {
  const { app, appVersion } = row;
  if (!app) return { name: t('mediaUploads.appUnknown'), version: appVersion, full: t('mediaUploads.appUnknown') };
  if (BROWSER.test(app)) {
    const name = t('mediaUploads.website');
    return { name, version: null, full: t('mediaUploads.websiteIn', { browser: [app, appVersion].filter(Boolean).join(' ') }) };
  }
  const [id, os] = app.split('/');
  const label = APPS.find(([is]) => is.test(id!))?.[1];
  const name = !label ? id! : os && SYSTEMS[os] ? t('mediaUploads.appOn', { app: t(label), system: SYSTEMS[os] }) : t(label);
  return { name, version: appVersion, full: name };
}

/** Open from the start: what needs an admin's eye. */
export const opensAtOnce = (row: Pick<AdminUploadRow, 'state' | 'bunnySend'>): boolean => row.state === 'stopped' || sendFailed(row);

export const sendFailed = (row: Pick<AdminUploadRow, 'bunnySend'>): boolean => row.bunnySend?.job?.status === 'failed' || row.bunnySend?.job?.status === 'cancelled';

/** Where the send to Bunny is, in words. */
export function sendText(t: Translator, locale: Locale, send: NonNullable<AdminUploadRow['bunnySend']>): string {
  if (!send.job) return t('mediaUploads.send.later');
  if (sendFailed({ bunnySend: send })) return t('mediaUploads.send.failed');
  const percent = arrivedPercent({ stored: send.sent, fileSize: send.fileSize }, locale);
  return t(send.job.status === 'retrying' ? 'mediaUploads.send.retrying' : 'mediaUploads.send.going', { percent });
}
