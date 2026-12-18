import type { DuplicateConfidence, DuplicateSignal, DuplicateVideo } from '@al-ummah/shared-types';

export interface DuplicateEvidence {
  contentHash?: string;
  importSource?: string;
  fingerprint?: string;
  titles: readonly string[];
  durationSeconds?: number;
  thumbnailHash?: string;
  keyframeHashes?: readonly (string | null)[];
  rendition?: { representation: string; digest: string };
}

export interface DuplicateMatch {
  confidence: DuplicateConfidence;
  signals: DuplicateSignal[];
}

export function normalizeDuplicateTitle(title: string): string {
  return title
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ß', 'ss')
    .replaceAll('ς', 'σ')
    .replace(/[\u0610-\u061a\u0640\u064b-\u065f\u0670\u06d6-\u06ed]/gu, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
}

function trigrams(characters: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (let i = 0; i < characters.length - 2; i++) {
    const trigram = characters.slice(i, i + 3).join('');
    counts.set(trigram, (counts.get(trigram) ?? 0) + 1);
  }
  return counts;
}

function titlesMatch(left: string, right: string): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  const leftCharacters = [...left];
  const rightCharacters = [...right];
  if (Math.min(leftCharacters.length, rightCharacters.length) < 8) return false;
  const leftTrigrams = trigrams(leftCharacters);
  const rightTrigrams = trigrams(rightCharacters);
  let shared = 0;
  for (const [trigram, count] of leftTrigrams) {
    shared += Math.min(count, rightTrigrams.get(trigram) ?? 0);
  }
  return (2 * shared) / (leftCharacters.length + rightCharacters.length - 4) >= 0.85;
}

function hashMatches(left?: string | null, right?: string | null): boolean {
  const hex = /^[a-f\d]{16}$/i;
  if (!left || !right || !hex.test(left) || !hex.test(right)) return false;
  let differingBits = BigInt('0x' + left) ^ BigInt('0x' + right);
  for (let distance = 0; differingBits !== 0n; distance++) {
    if (distance === 6) return false;
    differingBits &= differingBits - 1n;
  }
  return true;
}

function sameEvidence(left?: string, right?: string): boolean {
  return Boolean(left) && left === right;
}

export function matchDuplicateEvidence(left: DuplicateEvidence, right: DuplicateEvidence): DuplicateMatch | null {
  const exact: DuplicateSignal[] = [];
  const likely: DuplicateSignal[] = [];
  const possible: DuplicateSignal[] = [];

  if (sameEvidence(left.contentHash, right.contentHash)) exact.push('content_hash');
  if (sameEvidence(left.importSource, right.importSource)) exact.push('import_source');
  if (sameEvidence(left.fingerprint, right.fingerprint)) likely.push('upload_fingerprint');
  if (left.durationSeconds != null && right.durationSeconds != null &&
      Math.abs(left.durationSeconds - right.durationSeconds) <= 1) {
    const leftTitles = left.titles.map(normalizeDuplicateTitle);
    const rightTitles = right.titles.map(normalizeDuplicateTitle);
    if (leftTitles.some((title) => rightTitles.some((other) => titlesMatch(title, other)))) likely.push('title_duration');
    if (hashMatches(left.thumbnailHash, right.thumbnailHash)) possible.push('thumbnail_duration');
    const matchingFrames = left.keyframeHashes?.filter((hash, index) => hashMatches(hash, right.keyframeHashes?.[index]));
    if (matchingFrames && matchingFrames.length >= 2) possible.push('keyframe_duration');
    if (left.rendition && right.rendition && left.rendition.representation === right.rendition.representation &&
        sameEvidence(left.rendition.digest, right.rendition.digest)) possible.push('rendition_duration');
  }

  const signals = [...exact, ...likely, ...possible];
  if (exact.length) return { confidence: 'exact', signals };
  if (likely.length) return { confidence: 'likely', signals };
  if (possible.length) return { confidence: 'possible', signals };
  return null;
}

export function compareDuplicateKeepers(left: DuplicateVideo, right: DuplicateVideo): number {
  const leftPublic = left.visibility === 'public';
  const rightPublic = right.visibility === 'public';
  if (leftPublic !== rightPublic) return leftPublic ? -1 : 1;
  if (leftPublic) {
    const publicationOrder =
      Date.parse(left.publishedAt ?? left.uploadedAt) - Date.parse(right.publishedAt ?? right.uploadedAt);
    if (publicationOrder) return publicationOrder;
  }
  const viewsOrder = right.views - left.views;
  if (viewsOrder) return viewsOrder;
  const captionOrder = Number(right.captionLanguages.length > 0) - Number(left.captionLanguages.length > 0);
  if (captionOrder) return captionOrder;
  if (!leftPublic) {
    const uploadOrder = Date.parse(left.uploadedAt) - Date.parse(right.uploadedAt);
    if (uploadOrder) return uploadOrder;
  }
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}
