/**
 * Reads our Quran Foundation copy (AUN-CAPTIONS) from the private media bucket, written by the
 * processor's Content Sync job (`quran/current.json` → `quran/text/<version>/<surah>.json`).
 * A copy older than 7 days is never served (QF terms): callers get null and show references only.
 */
import { QuranIndex, QURAN_CURRENT_KEY, QURAN_MAX_STALE_MS, quranCopyFresh, quranIndexKey, quranPassage, quranTextKey, type QuranCurrent, type QuranIndexFile, type QuranRange, type QuranSurahFile, perTenant, tenantMap } from '@al-ummah/shared-types';

type Bucket = { get(key: string): Promise<{ json<T>(): Promise<T> } | null> };

const POINTER_TTL_MS = 5 * 60_000;
const MAX_SURAHS = 24;
const pointer = perTenant<{ at: number; value: QuranCurrent | null } | null>(() => null);
const surahs = tenantMap<string, QuranSurahFile>();

/** Test hook: forget the cached pointer and surahs. */
export function clearQuranCopyCache(): void {
  pointer.value = null;
  matcher.value = null;
  surahs.clear();
}

export async function readQuranCurrent(bucket: Bucket | undefined, now = Date.now()): Promise<QuranCurrent | null> {
  if (!bucket) return null;
  if (!pointer.value || now - pointer.value.at > POINTER_TTL_MS) {
    const obj = await bucket.get(QURAN_CURRENT_KEY);
    pointer.value = { at: now, value: obj ? await obj.json<QuranCurrent>() : null };
  }
  return pointer.value.value && quranCopyFresh(pointer.value.value, now) ? pointer.value.value : null;
}

export async function readQuranSurah(bucket: Bucket | undefined, surah: number, now = Date.now()): Promise<{ current: QuranCurrent; file: QuranSurahFile } | null> {
  const current = await readQuranCurrent(bucket, now);
  if (!current || !bucket) return null;
  const key = quranTextKey(current.version, surah);
  let file = surahs.get(key);
  if (!file) {
    const obj = await bucket.get(key);
    if (!obj) return null;
    file = await obj.json<QuranSurahFile>();
    if (surahs.size >= MAX_SURAHS) surahs.delete(surahs.keys().next().value!);
    surahs.set(key, file);
  }
  return { current, file };
}

/**
 * The matcher's index of the fresh copy (`quran/index/<version>.json`) for Admin Tools (TA-13), which
 * turns Quran spans of a transcript made on the admin's computer into verse keys before saving or
 * uploading anything. `expiresAt` is when the copy turns 7 days old: the app drops the index then.
 * Null when there is no fresh copy or its index is missing.
 */
export async function readQuranIndex(bucket: Bucket | undefined, now = Date.now()): Promise<{ index: QuranIndexFile; expiresAt: string } | null> {
  const current = await readQuranCurrent(bucket, now);
  if (!current || !bucket) return null;
  const obj = await bucket.get(quranIndexKey(current.version));
  if (!obj) return null;
  const index = await obj.json<QuranIndexFile>();
  if (index.v !== 1 || index.version !== current.version) return null;
  return { index, expiresAt: new Date(Date.parse(current.syncedAt) + QURAN_MAX_STALE_MS).toISOString() };
}

const matcher = perTenant<QuranIndex | null>(() => null);

/** The fresh copy's index ready for matching, kept per isolate; null when there is no fresh copy. */
export async function readQuranMatcher(bucket: Bucket | undefined, now = Date.now()): Promise<QuranIndex | null> {
  const current = await readQuranCurrent(bucket, now);
  if (!current) return null;
  if (matcher.value?.version !== current.version) {
    const file = await readQuranIndex(bucket, now);
    matcher.value = file ? new QuranIndex(file.index) : null;
  }
  return matcher.value;
}

export type PassageResult =
  | { status: 'ok'; current: QuranCurrent; file: QuranSurahFile; ayat: Array<{ ayah: number; text: string; partial: boolean }> }
  | { status: 'unavailable' | 'not_found' };

/** The official text of a range; `unavailable` when there is no fresh copy, `not_found` for a range the copy does not have. */
export async function readQuranPassage(bucket: Bucket | undefined, range: QuranRange, now = Date.now()): Promise<PassageResult> {
  const got = await readQuranSurah(bucket, range.from.surah, now);
  if (!got) return { status: (await readQuranCurrent(bucket, now)) ? 'not_found' : 'unavailable' };
  const passage = quranPassage(got.file, range);
  return passage ? { status: 'ok', current: got.current, file: got.file, ayat: passage.ayat } : { status: 'not_found' };
}
