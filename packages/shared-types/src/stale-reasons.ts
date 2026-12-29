/**
 * Why the upload reaper keeps, warns about or deletes an upload (api-videos lib/uploads/reaper.ts). A result stores the code
 * with its values, and the English sentence for logs and the delete history; admin says it in the page's language.
 * Results from before the codes have only the sentence, so `readStaleReason` finds the code in it.
 */
export const STALE_REASONS = {
  has_record: 'Has a record (not an orphan)',
  gone_at_bunny: 'Already gone at Bunny',
  other_environment: 'Belongs to another environment',
  live_stream: 'A live stream refers to it',
  no_upload_marker: 'Not created by an upload (no upload marker): only an admin Delete now removes it',
  bunny_has_it: 'Bunny status {status}: ready or encoding videos are never deleted',
  too_new: 'Younger than {hours} hours',
  no_record: 'No record; Bunny status {status}',
  record_gone: 'Record gone (the orphan sweep handles its Bunny video)',
  deleted_elsewhere: 'Deleted by another flow',
  finishing_delete: 'Finishing an interrupted abandon',
  already_deleted: 'Already abandoned',
  finished: 'Upload finished ({uploadStatus})',
  not_unfinished: 'Upload status {uploadStatus} is not an unfinished upload',
  not_an_upload: 'Not an upload record',
  bytes_arrived: 'Bunny status {status}: bytes arrived',
  active: 'Upload activity in the last {days} days',
  all_bytes: 'Every byte is at Bunny',
  progressing: 'Upload is progressing',
  telling_creator: 'No upload progress for {days} days; its creator is told before it goes',
  creator_told: 'Its creator was told; the last day has not passed',
  idle: 'No upload progress for {days} days; Bunny status {status}',
  idle_not_at_bunny: 'No upload progress for {days} days; not at Bunny',
  by_admin: 'Deleted by an admin; Bunny status {status}',
  by_admin_not_at_bunny: 'Deleted by an admin; not at Bunny',
  // Only in results stored by earlier versions
  active_hours: 'Upload activity in the last {hours} hours',
  idle_hours: 'No upload progress for {hours} hours; Bunny status {status}',
  idle_hours_not_at_bunny: 'No upload progress for {hours} hours; not at Bunny',
  reupload_time: 'Flagged for re-upload; the uploader has {days} days to re-upload',
} as const;

export type StaleReasonCode = keyof typeof STALE_REASONS;
export interface StaleReason {
  code: StaleReasonCode;
  values?: { status?: number; days?: number; hours?: number; uploadStatus?: string };
}

export const isStaleReasonCode = (code: unknown): code is StaleReasonCode => typeof code === 'string' && Object.hasOwn(STALE_REASONS, code);

/** The English sentence. */
export function staleReasonText({ code, values = {} }: StaleReason): string {
  return STALE_REASONS[code].replace(/\{(\w+)\}/g, (_, name: keyof typeof values) => String(values[name] ?? 'unknown'));
}

const NUMBERS = new Set(['status', 'days', 'hours']);
const PATTERNS = (Object.entries(STALE_REASONS) as [StaleReasonCode, string][]).map(([code, text]) => ({
  code,
  pattern: new RegExp(
    `^${text
      .split(/\{(\w+)\}/)
      .map((part, i) => (i % 2 ? (NUMBERS.has(part) ? `(?<${part}>\\d+)` : `(?<${part}>\\w+)`) : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      .join('')}$`,
  ),
}));

/** The code in a stored sentence; null when it is none of ours. */
export function readStaleReason(text: string | null | undefined): StaleReason | null {
  for (const { code, pattern } of text ? PATTERNS : []) {
    const found = pattern.exec(text!);
    if (!found) continue;
    const values = Object.fromEntries(Object.entries(found.groups ?? {}).map(([name, value]) => [name, NUMBERS.has(name) ? Number(value) : value]));
    return Object.keys(values).length ? { code, values } : { code };
  }
  return null;
}
