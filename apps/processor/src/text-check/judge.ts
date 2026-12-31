/**
 * How the two looks at a text become one answer (rules.ts): what the first one marks counts only when the second one
 * says so too and the words are quoted. The video review and AI moderation both decide here.
 */
import { locateQuote, passageOfText, type Located } from '../review/words';
import { readReply } from './reply';
import { MESSAGE_LOOK, MESSAGE_POLICY, parseTextLook, parseTextPolicy, plainText, readable, TEXT_LOOK, TEXT_POLICY, TEXT_POLICY_FORMAT, textLookFormat, textLookInput, textPolicyInput, type TextAbout, type TextExample, type TextField, type TextLookVerdict } from './rules';

/** The form of an answer (none: asked in words only), and whether the last one could not be read. */
export interface AskHow {
  format: unknown;
  again: boolean;
}
/** One question to the text model: its instructions, the input, and how long the answer may be. Gives the model's reply. */
export type Ask = (system: string, user: string, maxTokens: number, how: AskHow) => Promise<unknown>;

export interface Marked {
  category: string;
  score: number;
  /** The words the first look gave */
  said?: string | undefined;
  rationale?: string | undefined;
}
export interface Standing {
  score: number;
  /** Both looks agree; false: a person has to decide because the second one did not run, or is less sure than the first about a child */
  confirmed: boolean;
  rationale?: string | undefined;
  at?: Located | undefined;
  field?: TextField | undefined;
}

const CHILD = ['child_safety', 'S4'];
/** The first look's score from which a second one is asked about a child, and from which it cannot take the mark back */
const CHILD_ASK = 0.1;
const CHILD_SURE = 0.5;
export const asksForMinors = (f: Pick<Marked, 'category' | 'score'>): boolean => CHILD.includes(f.category) && f.score >= CHILD_ASK;

/** Which part of a video's text a quote is in. */
async function fieldOf(quote: string, about: TextAbout | undefined): Promise<TextField | undefined> {
  for (const { field, text } of about?.fields ?? []) if (await locateQuote(quote, passageOfText(plainText(text)).words)) return field;
  return undefined;
}

/** Whether a mark stands after the second look (`undefined`: it did not run); null when it does not. */
export async function standing(mark: Marked, verdict: TextLookVerdict[string] | undefined, words: ReturnType<typeof passageOfText>['words'], about?: TextAbout): Promise<Standing | null> {
  const sure = CHILD.includes(mark.category) && mark.score >= CHILD_SURE;
  // Not sure about a child: never taken back in silence
  if (verdict && !verdict.violates && !verdict.unsure && !sure) return null;
  const at = (await locateQuote(verdict?.quote, words)) ?? (await locateQuote(mark.said, words)) ?? undefined;
  const confirmed = !!verdict?.violates;
  const score = confirmed ? verdict!.score : verdict?.unsure ? Math.max(mark.score, CHILD_SURE) : mark.score;
  return {
    // Not confirmed: what the first look said stands, for a person
    score: confirmed && CHILD.includes(mark.category) ? Math.max(score, CHILD_SURE) : score,
    confirmed,
    rationale: (confirmed || verdict?.unsure ? verdict!.rationale : undefined) ?? mark.rationale,
    ...(at ? { at, field: await fieldOf(at.quote, about) } : {}),
  };
}

export interface Judged {
  /** What stands, by category */
  found: Array<Standing & { category: string; firstScore: number }>;
  /** Marked by the first look and taken back by the second */
  cleared: Array<{ category: string; score: number }>;
}

export interface Written {
  /** Already plain text (rules.ts plainText) */
  text: string;
  /** A comment, post or chat message: a doubt about a child counts */
  message?: boolean | undefined;
  about?: TextAbout | undefined;
  examples?: ((categories: string[]) => TextExample[]) | undefined;
}

/** The second look at what was marked, by whichever check marked it. Throws when it cannot be done. */
export async function confirmMarks(ask: Ask, input: Written, marks: Marked[]): Promise<Judged> {
  const out: Judged = { found: [], cleared: [] };
  if (!marks.length) return out;
  const categories = marks.map((m) => m.category);
  const look = { text: input.text, about: input.about, categories, examples: input.examples?.(categories) };
  const format = input.message ? undefined : textLookFormat(categories);
  const verdicts = await readable(async (again) => readReply(await ask(input.message ? MESSAGE_LOOK : TEXT_LOOK, textLookInput(look), lookTokens(categories.length), { format, again }), (content) => parseTextLook(content, categories, input.message)));
  const { words } = passageOfText(input.text);
  for (const mark of marks) {
    const stands = await standing(mark, verdicts[mark.category], words, input.about);
    if (stands) out.found.push({ ...stands, category: mark.category, firstScore: mark.score });
    else out.cleared.push({ category: mark.category, score: mark.score });
  }
  return out;
}

/** What a mark can also be about: contempt for a whole group is marked as an insult. */
const RELATED: Record<string, string> = { harassment: 'hate', sectarian_hate: 'hate' };

/**
 * As confirmMarks, for a message: the same second look is also asked what else a mark can be about, and always about a
 * child. That question starts low, so that the answer can be no.
 */
export async function confirmHints(ask: Ask, input: Written, marks: Marked[]): Promise<Judged> {
  if (!marks.length) return { found: [], cleared: [] };
  const has = (category: string) => marks.some((m) => m.category === category);
  const wider = marks.filter((m) => RELATED[m.category] === 'hate').map((m) => m.score);
  const added: Marked[] = [
    ...(wider.length && !has('hate') ? [{ category: 'hate', score: Math.max(...wider) }] : []),
    ...(marks.some((m) => CHILD.includes(m.category)) ? [] : [{ category: 'child_safety', score: CHILD_ASK }]),
  ];
  const { found, cleared } = await confirmMarks(ask, { ...input, message: true }, [...marks, ...added]);
  const extra = (category: string) => added.some((a) => a.category === category);
  // Found under the narrower name already: the wider one says nothing new. About a child it always does
  const known = (category: string) => found.some((f) => RELATED[f.category] === category);
  return { found: found.filter((f) => !extra(f.category) || !known(f.category)), cleared: cleared.filter((c) => !extra(c.category)) };
}

/** `policy`: a score and a 25-word quote in Arabic for every category, and the rationale, fit */
export const LOOK_TOKENS = { policy: 1500, base: 200, each: 150 } as const;
export const lookTokens = (categories: number): number => LOOK_TOKENS.base + categories * LOOK_TOKENS.each;

/**
 * Both looks at a title with its description, or any other written text. `doubt`: the first score a second look is asked
 * from; `hints`: what another check marked in a message, asked about as well.
 */
export async function judgeWritten(ask: Ask, input: Written, doubt: (category: string) => number, hints: Marked[] = []): Promise<Judged> {
  const first = await readable(async (again) => readReply(await ask(input.message ? MESSAGE_POLICY : TEXT_POLICY, textPolicyInput(input.text, input.about), LOOK_TOKENS.policy, { format: TEXT_POLICY_FORMAT, again }), parseTextPolicy));
  const marks = Object.entries(first.scores)
    .map(([category, score]): Marked => ({ category, score, said: first.quotes?.[category], rationale: first.rationale }))
    .filter((m) => m.score >= doubt(m.category) || asksForMinors(m));
  if (!input.message) return confirmMarks(ask, input, marks);
  for (const hint of hints) {
    const same = marks.find((m) => m.category === hint.category);
    if (same) same.score = Math.max(same.score, hint.score);
    else marks.push(hint);
  }
  return confirmHints(ask, input, marks);
}
