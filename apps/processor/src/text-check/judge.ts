/**
 * How the two looks at a text become one answer (rules.ts): what the first one marks counts only when the second one
 * says so too and the words are quoted. The video review and AI moderation both decide here.
 */
import { locateQuote, passageOfText, type Located } from '../review/words';
import { parseTextLook, parseTextPolicy, plainText, readable, TEXT_LOOK, TEXT_POLICY, textLookInput, textPolicyInput, type TextAbout, type TextExample, type TextField, type TextLookVerdict } from './rules';

/** One question to the text model: its instructions, the input, and how long the answer may be. */
export type Ask = (system: string, user: string, maxTokens: number) => Promise<unknown>;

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
  if (verdict && !verdict.violates && !sure) return null;
  const at = (await locateQuote(verdict?.quote, words)) ?? (await locateQuote(mark.said, words)) ?? undefined;
  const confirmed = !!verdict?.violates;
  const score = confirmed ? verdict!.score : mark.score;
  return {
    // Not confirmed: what the first look said stands, for a person
    score: confirmed && CHILD.includes(mark.category) ? Math.max(score, CHILD_SURE) : score,
    confirmed,
    rationale: (confirmed ? verdict!.rationale : undefined) ?? mark.rationale,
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
  about?: TextAbout | undefined;
  examples?: ((categories: string[]) => TextExample[]) | undefined;
}

/** The second look at what was marked, by whichever check marked it. Throws when it cannot be done. */
export async function confirmMarks(ask: Ask, input: Written, marks: Marked[]): Promise<Judged> {
  const out: Judged = { found: [], cleared: [] };
  if (!marks.length) return out;
  const categories = marks.map((m) => m.category);
  const look = { text: input.text, about: input.about, categories, examples: input.examples?.(categories) };
  const verdicts = await readable(async () => parseTextLook(await ask(TEXT_LOOK, textLookInput(look), lookTokens(categories.length)), categories));
  const { words } = passageOfText(input.text);
  for (const mark of marks) {
    const stands = await standing(mark, verdicts[mark.category], words, input.about);
    if (stands) out.found.push({ ...stands, category: mark.category, firstScore: mark.score });
    else out.cleared.push({ category: mark.category, score: mark.score });
  }
  return out;
}

/**
 * What a mark can really be about when the check that made it has no question of that name (comments, posts and chat):
 * talk to a child is marked as sexual, contempt for a whole group as an insult.
 */
const RELATED: Record<string, string> = { sexual: 'S4', S12: 'S4', harassment: 'S10', sectarian_hate: 'S10' };

/** As confirmMarks, and the same second look is also asked what else a mark can be about. It starts low about a child, so that it can say no. */
export async function confirmHints(ask: Ask, input: Written, marks: Marked[]): Promise<Judged> {
  const from = (category: string) => marks.filter((m) => RELATED[m.category] === category);
  const added = [...new Set(marks.map((m) => RELATED[m.category]))]
    .filter((c): c is string => !!c && !marks.some((m) => m.category === c))
    .map((category): Marked => ({ category, score: CHILD.includes(category) ? CHILD_ASK : Math.max(...from(category).map((m) => m.score)) }));
  const { found, cleared } = await confirmMarks(ask, input, [...marks, ...added]);
  const extra = (category: string) => added.some((a) => a.category === category);
  // Found under the narrower name already: the wider one says nothing new. About a child it always does
  const known = (category: string) => !CHILD.includes(category) && found.some((f) => RELATED[f.category] === category);
  return { found: found.filter((f) => !extra(f.category) || !known(f.category)), cleared: cleared.filter((c) => !extra(c.category)) };
}

export const LOOK_TOKENS = { policy: 700, base: 200, each: 150 } as const;
export const lookTokens = (categories: number): number => LOOK_TOKENS.base + categories * LOOK_TOKENS.each;

/** Both looks at a title with its description, or any other written text. `doubt`: the first score a second look is asked from. */
export async function judgeWritten(ask: Ask, input: Written, doubt: (category: string) => number): Promise<Judged> {
  const first = await readable(async () => parseTextPolicy(await ask(TEXT_POLICY, textPolicyInput(input.text, input.about), LOOK_TOKENS.policy)));
  const marks = Object.entries(first.scores)
    .map(([category, score]): Marked => ({ category, score, said: first.quotes?.[category], rationale: first.rationale }))
    .filter((m) => m.score >= doubt(m.category) || asksForMinors(m));
  return confirmMarks(ask, input, marks);
}
