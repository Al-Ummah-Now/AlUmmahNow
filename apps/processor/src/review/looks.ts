/**
 * Two looks before anything holds a video (docs/specs/VIDEO-REVIEW.md §4). The first one is quick and reacts to a
 * great deal; what it finds holds only when the second one, which sees the picture alone or the words with what stands
 * around them, says so too. When the second look cannot run, a person decides.
 */
import { aboutChildren, reviewFindingHolds, type ReviewFinding, type VideoReviewSettings } from '@al-ummah/shared-types';
import { asksForMinors, standing } from '../text-check/judge';
import type { TextAbout } from '../text-check/rules';
import type { ImageScores, ModerationProvider, TextExample, TextVerdict, Usage } from './provider';
import { ProviderError } from './provider';
import { RunStopped, type SavedRun } from './progress';
import type { Passage } from './words';

/** Scores below this are not kept as findings (they never affect routing). */
export const KEEP_SCORE = 0.05;
export const TEXT_LIMIT_MS = 120_000;
const LATIN = /[A-Za-z]{3,}/;

/** Llama Guard's code for what the platform has a category of its own for: one finding about it, not two */
const SAME_RULE: Record<string, string> = { S4: 'child_safety', S10: 'hate', S11: 'self_harm', S12: 'sexual_explicit_language' };

/** Findings a person has called wrong, as category and content hash: they are not raised again (answers.ts). */
export type Silenced = ReadonlySet<string>;
export const silenceKey = (category: string, hash: string) => `${category}|${hash}`;
/** Nothing about a child is ever left out, whatever was answered. */
export const isSilenced = (silenced: Silenced | undefined, category: string, hash: string | undefined): boolean => !!hash && !aboutChildren(category) && !!silenced?.has(silenceKey(category, hash));

/** What is to be looked at is not made yet: the check waits, which is no failed attempt (consumer.ts). */
export class NotReadyYet extends ProviderError {
  constructor(message: string) {
    super(message, true);
  }
}

export interface LookDeps {
  provider: ModerationProvider;
  run: Pick<SavedRun, 'step' | 'usage'>;
  settings: VideoReviewSettings;
  silenced?: Silenced | undefined;
  examples?: ((categories: string[]) => TextExample[]) | undefined;
  /** On the last attempt: a step that fails is counted, and the rest of the check goes on. Else it throws. */
  failed?: ((step: string, error: unknown) => void) | undefined;
  /** So much has failed that the rest is left: it is for a person as it is */
  gaveUp?: (() => boolean) | undefined;
}

/** The step's result; null when it failed for good. */
export async function lastTry<T>(deps: Pick<LookDeps, 'failed' | 'gaveUp'>, step: string, work: () => Promise<T>): Promise<T | null> {
  if (deps.gaveUp?.()) return null;
  try {
    return await work();
  } catch (error) {
    if (!deps.failed || error instanceof RunStopped || error instanceof NotReadyYet) throw error;
    deps.failed(step, error);
    return null;
  }
}

async function firstLook(provider: ModerationProvider, text: string, usage: Usage[], about: TextAbout | undefined): Promise<{ guard: TextVerdict | null; policy: TextVerdict }> {
  // Llama Guard does not read Arabic, and says yes or no to a subject: it hints at speech with Latin script, and never judges a title
  const guard = !about && LATIN.test(text) ? await provider.guardText(text, usage) : null;
  return { guard, policy: await provider.policyText(text, about, usage) };
}

export interface PassageInput {
  passage: Pick<Passage, 'text' | 'words'>;
  before?: string | undefined;
  after?: string | undefined;
  source: 'metadata' | 'transcript';
  /** What a written text is */
  about?: TextAbout | undefined;
  quranRef?: string | undefined;
  /** Names its steps */
  name: string;
}

/** What is wrong with a passage of text, as far as both looks agree. */
export async function checkPassage(deps: LookDeps, input: PassageInput): Promise<ReviewFinding[]> {
  const { provider, run, settings } = deps;
  const { passage, source, quranRef, name } = input;
  const first = await lastTry(deps, name, () => run.step(name, TEXT_LIMIT_MS, () => firstLook(provider, passage.text, run.usage, source === 'metadata' ? (input.about ?? {}) : undefined)));
  if (!first) return [];
  const { models } = settings;
  const seen = new Map<string, ReviewFinding & { said?: string | undefined }>();
  const add = (verdict: TextVerdict | null, model: string) => {
    for (const [category, score] of Object.entries(verdict?.scores ?? {})) {
      if (score >= KEEP_SCORE && score > (seen.get(category)?.score ?? 0)) seen.set(category, { source, category, score, text: passage.text, model, rationale: verdict!.rationale, said: verdict!.quotes?.[category], ...(quranRef ? { quranRef } : {}) });
    }
  };
  add(first.guard, models.textGuard);
  add(first.policy, models.textPolicy);

  const out: ReviewFinding[] = [];
  const doubtful = [...seen.values()].filter((f) => reviewFindingHolds(f, settings, 'enforce') || asksForMinors(f));
  // A recitation that counts for nothing is kept as a remark, as it was found
  for (const f of seen.values()) if (quranRef && !doubtful.includes(f)) out.push(bare(f));
  if (!doubtful.length) return out;

  const categories = doubtful.map((f) => f.category);
  const second = await lastTry(deps, `${name}:look`, () =>
    run.step(`${name}:look`, TEXT_LIMIT_MS, () => provider.confirmText({ text: passage.text, before: input.before, after: input.after, about: input.about, categories, examples: deps.examples?.(categories) }, run.usage)),
  );
  for (const f of doubtful) {
    const verdict = second?.[f.category];
    const stands = await standing(f, verdict, passage.words, input.about);
    if (!stands || isSilenced(deps.silenced, f.category, stands.at?.hash)) continue;
    const { at } = stands;
    out.push({
      ...bare(f),
      score: stands.score,
      firstScore: f.score,
      model: verdict ? models.textPolicy : f.model,
      rationale: stands.rationale,
      ...(stands.field ? { field: stands.field } : {}),
      ...(at ? { quote: at.quote, contentHash: at.hash } : {}),
      ...(at && source === 'transcript' ? { atMs: at.startMs, endMs: at.endMs, timeApprox: at.approx } : {}),
    });
  }
  return out.filter((f) => !SAME_RULE[f.category] || !out.some((o) => o.category === SAME_RULE[f.category]));
}

function bare(found: ReviewFinding & { said?: string | undefined }): ReviewFinding {
  const finding = { ...found };
  delete finding.said;
  return finding;
}

// ---------------------------------------------------------------------------
// Pictures
// ---------------------------------------------------------------------------

export interface SeenFrame {
  atMs: number;
  key: string;
  hash: string;
  /** Which call of the first look it was in: pictures of one call can be mixed up */
  call: number;
  scores: ImageScores;
}

const NSFW = ['sexual', 'gore', 'disturbing'] as const;
export const highestScore = (s: ImageScores) => Math.max(...NSFW.map((c) => s[c]));
export const highestCategory = (s: ImageScores) => [...NSFW].sort((a, b) => s[b] - s[a])[0]!;

/** Pictures this close, over at most this long, are one scene */
const SCENE_GAP_MS = 10_000;
const SCENE_MS = 60_000;
const LOOKS_PER_SCENE = 4;

/**
 * The frames the second look sees, the most suspicious first: of every scene with something in it the highest few,
 * every frame the first look is sure about, and the frames that were in one call with such a frame.
 */
export function framesToLookAt(frames: SeenFrame[], settings: VideoReviewSettings): SeenFrame[] {
  const t = settings.thresholds;
  const suspicious = frames
    .filter((f) => highestScore(f.scores) >= t.nsfwScreen || NSFW.some((category) => reviewFindingHolds({ category, score: f.scores[category] }, settings, 'enforce')))
    .sort((a, b) => a.atMs - b.atMs);
  const picked = new Set<SeenFrame>();
  const byScore = (a: SeenFrame, b: SeenFrame) => highestScore(b.scores) - highestScore(a.scores);
  let scene: SeenFrame[] = [];
  const close = () => {
    for (const f of [...scene].sort(byScore).slice(0, LOOKS_PER_SCENE)) picked.add(f);
    scene = [];
  };
  for (const f of suspicious) {
    const last = scene[scene.length - 1];
    if (last && (f.atMs - last.atMs > SCENE_GAP_MS || f.atMs - scene[0]!.atMs > SCENE_MS)) close();
    scene.push(f);
  }
  close();
  const sure = suspicious.filter((f) => highestScore(f.scores) >= t.nsfwHit);
  const calls = new Set(sure.map((f) => f.call));
  for (const f of frames) if (sure.includes(f) || (calls.has(f.call) && highestScore(f.scores) >= KEEP_SCORE)) picked.add(f);
  return [...picked].sort(byScore);
}

/**
 * A minor in the picture is no fault of a video. It is kept where it matters: on a picture with something wrong, and
 * everywhere once there is anything sexual in the video, so the two are always seen together (routeReview escalates).
 */
export function relevantMinors(minors: ReviewFinding[], found: ReviewFinding[], settings: VideoReviewSettings): ReviewFinding[] {
  const sexual = found.some((f) => (f.category === 'sexual' || f.category === 'sexual_explicit_language') && f.score > settings.thresholds.escalate);
  const wrong = new Set(found.filter((f) => (NSFW as readonly string[]).includes(f.category)).map((f) => f.mediaKey ?? f.source));
  const kept = sexual ? minors : minors.filter((m) => wrong.has(m.mediaKey ?? m.source));
  return [...kept].sort((a, b) => b.score - a.score).slice(0, 20);
}
