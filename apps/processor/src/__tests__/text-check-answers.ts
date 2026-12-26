/** Answers of the shared text check (../text-check) for tests: nothing here calls a model. */
import { TEXT_CATEGORIES } from '../text-check/rules';

type Input = { messages?: Array<{ content: unknown }> };
const messageOf = (input: unknown, i: number) => String((input as Input | undefined)?.messages?.[i]?.content ?? '');
export const isFirstLook = (input: unknown) => messageOf(input, 0).startsWith('You review text');
export const isSecondLook = (input: unknown) => messageOf(input, 0).startsWith('A first, quick check');

/** A full first answer: every category at zero except these. */
export const firstAnswer = (scores: Record<string, number> = {}, quotes: Record<string, string> = {}) => ({ scores: { ...Object.fromEntries(TEXT_CATEGORIES.map((c) => [c, 0])), ...scores }, quotes, rationale: 'first' });

/** What the second look was asked about, by the names the model reads. */
export const askedAbout = (input: unknown): string[] => [...messageOf(input, 1).split('\n<')[0]!.matchAll(/^- ([a-z_A-Z0-9]+):/gm)].map((m) => m[1]!);

/** The second look says the same to everything it is asked about, except about a child, which every message is asked about: there it says no. */
export const secondAnswer = (input: unknown, violates = true, over: Record<string, unknown> = {}) => ({
  verdicts: Object.fromEntries(askedAbout(input).map((name) => name === 'child_safety' && !over.child ? [name, { violates: false, score: 0 }] : [name, { violates, score: violates ? 0.6 : 0, quote: '', rationale: violates ? 'second' : '', ...over }])),
});
